import { chmodSync, readFileSync, writeFileSync } from "node:fs";

import { ApiError } from "../api.mjs";
import { UsageError } from "../errors.mjs";
import { enc, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "API keys, tokens and service logins: ElevenLabs, OpenAI, Google OAuth, Airtable, ... (admin only)";

export const help = `dataops secrets - the team secrets store (admin only)

The place to look first when you need a credential for a service: API keys
(e.g. elevenlabs: api_key, openai-*: api_key), bot and deploy tokens, OAuth
client secrets, and shared service logins (e.g. airtable: username, password,
url). Values are encrypted at rest, returned only to a get of a single
secret, never shown in lists, and every access is audited (who, when,
which fields, from the CLI, the portal or the backend itself).

Usage
  dataops secrets list [filter]                 Names + field names, never values;
                                                filter is a case-insensitive substring
                                                of the name or a field (e.g. eleven, api_key)
  dataops secrets get <name>                    All fields as JSON on stdout
  dataops secrets get <name> --field password   One raw value on stdout (pipe-friendly)
  dataops secrets get <name> --field password --out /tmp/pw
                                                Write to a file (mode 600) instead
  dataops secrets usage [--days N]              Review report: every secret with last-accessed
                                                time, accesses in the last N days (default 90)
                                                and in total, stale ones first. Names and
                                                metadata only; it never changes or deletes
  dataops secrets set <name> --field username=me@x.y --field password
                                                Bare --field reads that value from
                                                stdin: printf '%s' "$PW" | dataops secrets set airtable --field password
  dataops secrets set <name> --from-file secret.json [-]
                                                JSON object {"field": "value"}; "-" reads stdin
  dataops secrets delete <name>
  dataops secrets passkey-code <owner-email>    One-time code to set up a passkey on
                                                https://ops.dtcdev.click/secrets (works
                                                once, for 15 minutes)

Notes
  set replaces the whole field set; include every field you want to keep.
  Confirmations go to stdout; pipe only with --field or --json.
  Names are 1-64 chars: lowercase letters, digits, '.', '_', '-'.
  Values never go through --json output, list results, or error messages.
`;

/** One secret's fields, reading bare `--field k` values from stdin. */
function collectFields(args) {
  let specs = args.field;
  if (specs === undefined) specs = [];
  else if (!Array.isArray(specs)) specs = [specs];

  const fields = {};
  if (args.fromFile !== undefined) {
    if (args.fromFile === true) throw new UsageError("--from-file needs a path, or - for stdin.");
    const raw = args.fromFile === "-" ? readFileSync(0, "utf8") : readFileSync(args.fromFile, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UsageError("--from-file is not valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new UsageError("--from-file must hold a JSON object of {field: value}.");
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string" || !value) throw new UsageError(`--from-file field '${key}' must be a non-empty string.`);
      fields[key] = value;
    }
  }

  const bare = [];
  for (const spec of specs) {
    if (typeof spec !== "string" || !spec) throw new UsageError("--field needs KEY=VALUE, or KEY to read the value from stdin.");
    const eq = spec.indexOf("=");
    if (eq === -1) {
      bare.push(spec);
      continue;
    }
    const key = spec.slice(0, eq);
    const value = spec.slice(eq + 1);
    if (!key || !value) throw new UsageError("--field needs KEY=VALUE with both parts non-empty.");
    fields[key] = value;
  }
  if (bare.length > 1) throw new UsageError("Only one --field KEY may read its value from stdin; pass the rest as KEY=VALUE or via --from-file.");
  for (const key of bare) fields[key] = readStdinValue(key);

  if (!Object.keys(fields).length) {
    throw new UsageError("Nothing to set: pass --field KEY=VALUE, --field KEY (value on stdin), or --from-file.");
  }
  return fields;
}

function readStdinValue(key) {
  const text = readFileSync(0, "utf8");
  // One trailing newline is the shell's `echo`/heredoc convention, not data.
  const value = text.replace(/\n$/, "");
  if (!value) throw new UsageError(`No value on stdin for --field ${key}.`);
  return value;
}

export async function list(args, io) {
  const result = await apiFor(args).get("/api/secrets");
  const filter = args._.join(" ").trim().toLowerCase();
  const secrets = (result?.secrets || []).filter((secret) =>
    !filter || [secret.name, ...(secret.fields || [])].some((text) => String(text || "").toLowerCase().includes(filter)),
  );
  if (args.json) return filter ? { ...result, secrets } : result;
  table(io, secrets, [
    ["NAME", (secret) => secret.name],
    ["FIELDS", (secret) => (secret.fields || []).join(",")],
    ["UPDATED", (secret) => String(secret.updatedAt || "").slice(0, 16).replace("T", " ")],
    ["BY", (secret) => secret.updatedBy || ""],
  ], filter ? `No secrets match "${filter}". Run \`dataops secrets list\` to see every name.` : "No secrets stored.");
  return result;
}

/** Tells the audit trail this read came from the CLI. */
const CLIENT_HEADER = { "X-DataOps-Client": "cli" };

export async function usage(args, io) {
  let days = 90;
  if (args.days !== undefined) {
    days = Number(args.days);
    if (args.days === true || !Number.isInteger(days) || days < 1 || days > 3650) {
      throw new UsageError("--days needs a whole number from 1 to 3650.");
    }
  }
  const report = await apiFor(args).get("/api/secrets/_usage", { query: { days } });
  if (args.json) return report;
  const secrets = report?.secrets || [];
  const stale = secrets.filter((secret) => secret.stale).length;
  io.print(`Secret usage, last ${report.days} days (since ${String(report.since).slice(0, 10)}): ${stale} of ${secrets.length} stale.`);
  if (report.windowCoversUntrackedRuntime) {
    io.print(`Note: the backend's own reads are recorded only from ${report.runtimeTrackingSince}; a secret used just by the backend can show as stale until the window fits inside that history.`);
  }
  table(io, secrets, [
    ["FLAG", (secret) => (secret.stale ? (secret.accessesTotal ? "STALE" : "STALE (never)") : "ok")],
    ["NAME", (secret) => secret.name],
    ["LAST ACCESSED", (secret) => (secret.lastAccessedAt ? secret.lastAccessedAt.slice(0, 16).replace("T", " ") : "never")],
    ["BY", (secret) => (secret.lastAccessedBy ? `${secret.lastAccessedBy}${secret.lastClient ? ` (${secret.lastClient})` : ""}` : "")],
    [`IN ${report.days}D`, (secret) => String(secret.accessesInWindow)],
    ["TOTAL", (secret) => String(secret.accessesTotal)],
  ], "No secrets stored.");
  io.print("Review only: nothing here is deleted or changed. Remove an unused secret yourself with `dataops secrets delete <name>`.");
  return report;
}

export async function get(args, io) {
  const name = positional(args, 0, "dataops secrets get <name> [--field password] [--out file]");
  const wanted = typeof args.field === "string" && args.field ? args.field : undefined;
  const secret = await apiFor(args).get(`/api/secrets/${enc(name)}`, {
    headers: CLIENT_HEADER,
    query: wanted ? { field: wanted } : undefined,
  });
  const fields = secret?.secret?.fields || {};

  if (args.field !== undefined) {
    if (typeof args.field !== "string" || !args.field) throw new UsageError("--field needs a field name.");
    const field = args.field;
    if (!(field in fields)) {
      const available = Object.keys(fields).join(", ") || "none";
      throw new ApiError(404, { error: `Secret '${name}' has no field '${field}' (fields: ${available})` }, `secret:${name}`);
    }
    if (args.out !== undefined) {
      if (args.out === true || args.out === "") throw new UsageError("--out needs a file path.");
      writeOut(args.out, fields[field]);
      return { written: args.out, name, field };
    }
    if (args.json) return { name, field, value: fields[field] };
    io.print(fields[field]);
    return undefined;
  }

  if (args.out !== undefined) {
    if (args.out === true || args.out === "") throw new UsageError("--out needs a file path.");
    writeOut(args.out, `${JSON.stringify(fields, null, 2)}\n`);
    return { written: args.out, name };
  }
  return secret;
}

export async function set(args, io) {
  const name = positional(args, 0, "dataops secrets set <name> --field KEY=VALUE ... | --from-file file.json");
  const fields = collectFields(args);
  const result = await apiFor(args).put(`/api/secrets/${enc(name)}`, { fields });
  if (!args.json) io.print(`Set ${name} (${(result?.secret?.fields || Object.keys(fields)).join(", ")}).`);
  return result;
}

export async function remove(args, io) {
  const name = positional(args, 0, "dataops secrets delete <name>");
  const result = await apiFor(args).delete(`/api/secrets/${enc(name)}`);
  if (!args.json) io.print(`Deleted ${name}.`);
  return result;
}

export async function passkeyCode(args, io) {
  const email = positional(args, 0, "dataops secrets passkey-code <owner-email>");
  const result = await apiFor(args).post("/api/secret-viewer/enrollment-codes", { email });
  if (!args.json) {
    const until = new Date(result.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    io.print(`Passkey setup code for ${result.email}: ${result.code}`);
    io.print(`Works once, until ${until}. On the phone, open /secrets in DataOps, sign in as ${result.email}, and enter the code.`);
  }
  return result;
}

function writeOut(path, contents) {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export const commands = { list, get, usage, set, delete: remove, "passkey-code": passkeyCode };

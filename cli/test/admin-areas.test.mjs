import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const tempRoot = mkdtempSync(path.join(tmpdir(), "dataops-admin-areas-"));
const previousEnv = {
  DATAOPS_CONFIG_DIR: process.env.DATAOPS_CONFIG_DIR,
  DATAOPS_URL: process.env.DATAOPS_URL,
  DATAOPS_TOKEN: process.env.DATAOPS_TOKEN,
};
process.env.DATAOPS_CONFIG_DIR = path.join(tempRoot, "config");
const PORTAL = "https://portal.test";
process.env.DATAOPS_URL = PORTAL;
delete process.env.DATAOPS_TOKEN;

const { FAMILIES, run, usage } = await import("../src/cli.mjs");
const { deleteProfile, resolveProfile, saveProfile } = await import("../src/config.mjs");
const {
  ADMIN_AREAS,
  ADMIN_ONLY_COMMANDS,
  CLOSED_API_SOURCES,
  cachedViewer,
  closedPrefixes,
  helpWithout,
} = await import("../src/adminAreas.mjs");

const originalFetch = globalThis.fetch;
const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function captureIo() {
  const out = [];
  const errors = [];
  return { out, errors, log: (line) => out.push(String(line)), error: (line) => errors.push(String(line)), text: () => out.join("\n") };
}

/** A fake portal: routes keyed "METHOD /path"; every call is recorded. */
function fakePortal(routes = {}) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const call = `${options.method || "GET"} ${new URL(url).pathname}`;
    calls.push(call);
    const answer = routes[call];
    if (!answer) return new Response(JSON.stringify({ error: `no fake for ${call}` }), { status: 404 });
    return new Response(JSON.stringify(answer.body ?? answer), { status: answer.status || 200 });
  };
  return calls;
}

/** Store a person's device login whose cached identity carries `role`. */
function signInAs(role, extra = {}) {
  saveProfile(PORTAL, {
    accessToken: "synthetic-access-token",
    refreshToken: "synthetic-refresh-token",
    expiresAt: "2999-01-01T00:00:00.000Z",
    user: { id: "u1", name: "Val", email: "val@example.test", ...(role ? { role } : {}) },
    label: "test",
    ...extra,
  });
}

const WHOLE_GROUPS = Object.entries(ADMIN_ONLY_COMMANDS).filter(([, entry]) => !entry.only).map(([name]) => name);
const listed = (text, name) => new RegExp(`^  ${name}\\s`, "m").test(text);

beforeEach(() => {
  deleteProfile(PORTAL);
  delete process.env.DATAOPS_TOKEN;
  globalThis.fetch = async () => {
    throw new Error("unexpected network call");
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("admin-only areas in help", () => {
  test("an admin sees every command group", async () => {
    signInAs("admin");
    const io = captureIo();
    assert.equal(await run(["--help"], io), 0);
    for (const name of Object.keys(FAMILIES)) assert.ok(listed(io.text(), name), `${name} is listed`);
    assert.match(io.text(), /dataops secrets list/);
    assert.equal(io.text(), usage());
  });

  test("an operator does not see the admin-only groups, and sees the rest", async () => {
    signInAs("operator");
    const io = captureIo();
    assert.equal(await run(["--help"], io), 0);
    for (const name of WHOLE_GROUPS) assert.equal(listed(io.text(), name), false, `${name} is hidden`);
    for (const name of Object.keys(FAMILIES).filter((family) => !WHOLE_GROUPS.includes(family))) {
      assert.ok(listed(io.text(), name), `${name} is listed`);
    }
    assert.doesNotMatch(io.text(), /dataops secrets list/);
    // The owner's list: finance, bookkeeping, inventory, admin users, documents, CRM, sales campaigns.
    for (const name of ["finance", "bookkeeping", "inventory", "invoices", "reconcile", "crm", "sponsors", "sales-campaigns", "email-queue", "library", "esign"]) {
      assert.ok(WHOLE_GROUPS.includes(name), `${name} is admin-only`);
    }
  });

  test("an unknown role, an agent token, a service credential and DATAOPS_TOKEN see everything", async () => {
    const full = usage();
    const shown = async () => {
      const io = captureIo();
      assert.equal(await run(["--help"], io), 0);
      return io.text();
    };
    assert.equal(await shown(), full, "not signed in");
    signInAs("");
    assert.equal(await shown(), full, "login with no cached role");
    saveProfile(PORTAL, { kind: "agent", token: "dops_synthetic", user: { id: "u1", role: "operator" } });
    assert.equal(await shown(), full, "agent token");
    saveProfile(PORTAL, { kind: "service", clientId: "svc", clientSecret: "synthetic", user: null });
    assert.equal(await shown(), full, "service credential");
    signInAs("operator");
    process.env.DATAOPS_TOKEN = "dops_synthetic";
    assert.equal(await shown(), full, "environment token wins over the stored login");
    assert.equal(cachedViewer().restricted, false);
  });

  test("group help drops only the admin-only subcommands for an operator", async () => {
    signInAs("operator");
    const team = captureIo();
    assert.equal(await run(["team", "--help"], team), 0);
    assert.match(team.text(), /dataops team list/);
    assert.match(team.text(), /dataops team set-default-assignee/);
    for (const hidden of ADMIN_ONLY_COMMANDS.team.only) assert.doesNotMatch(team.text(), new RegExp(`dataops team ${hidden}\\b`));
    assert.doesNotMatch(team.text(), /Only added people can sign in/, "continuation lines go with their entry");

    const newsletter = captureIo();
    assert.equal(await run(["help", "newsletter"], newsletter), 0);
    assert.doesNotMatch(newsletter.text(), /dataops newsletter sync </);
    assert.doesNotMatch(newsletter.text(), /retired\s+schedule sheet/);
    assert.match(newsletter.text(), /dataops newsletter sync-tasks/);
    assert.match(newsletter.text(), /dataops newsletter delete/);

    // The erasure reply goes through the email queue; the rest of the case does not.
    const erasure = captureIo();
    assert.equal(await run(["erasure", "--help"], erasure), 0);
    assert.doesNotMatch(erasure.text(), /^\s*draft --case-dir/m);
    assert.doesNotMatch(erasure.text(), /^\s*mail-status --case-dir/m);
    assert.match(erasure.text(), /^\s*delivery-status --case-dir/m);
    assert.match(erasure.text(), /^\s*status --case-dir/m);

    const unknown = captureIo();
    assert.equal(await run(["users", "nope"], unknown), 2);
    assert.match(unknown.errors[0], /One of: list\.$/);

    signInAs("admin");
    const adminTeam = captureIo();
    assert.equal(await run(["team", "--help"], adminTeam), 0);
    assert.equal(adminTeam.text(), FAMILIES.team.help);
  });

  test("helpWithout leaves text untouched when nothing is hidden", () => {
    assert.equal(helpWithout(FAMILIES.team.help, "team", []), FAMILIES.team.help);
  });
});

describe("running an admin-only command as an operator", () => {
  test("prints one clear line, exits 3 and never calls the API", async () => {
    signInAs("operator");
    const calls = fakePortal();
    const cases = [
      [["bookkeeping", "show", "2026-10"], /^Bookkeeping is available to admin accounts only \(signed in as val@example\.test, role operator\)\./],
      [["inventory", "list"], /^Inventory is available to admin accounts only/],
      [["finance", "summary"], /^Finance is available to admin accounts only/],
      [["crm", "companies", "list"], /^CRM is available to admin accounts only/],
      [["sponsors", "list"], /^CRM is available to admin accounts only/],
      [["sales-campaigns", "list"], /^Sales campaigns is available to admin accounts only/],
      [["email-queue", "list"], /^Email queue is available to admin accounts only \(signed in as val@example\.test, role operator\)\./],
      [["email-queue", "show", "eq-1"], /^Email queue is available to admin accounts only/],
      [["email-queue", "review", "eq-1"], /^Email queue is available to admin accounts only/],
      [["email-queue", "create", "--key", "k", "--to", "a@example.test", "--subject", "S", "--text", "T"], /^Email queue is available to admin accounts only/],
      [["email-queue", "drain", "--dry-run"], /^Email queue is available to admin accounts only/],
      [["email-queue", "settings"], /^Email queue is available to admin accounts only/],
      [["email-queue", "--help"], /^Email queue is available to admin accounts only/],
      [["erasure", "draft", "--case-dir", "/nowhere", "--thread", "t", "--subject", "s"], /^Email queue is available to admin accounts only/],
      [["erasure", "mail-status", "--case-dir", "/nowhere"], /^Email queue is available to admin accounts only/],
      [["library", "list"], /^Documents is available to admin accounts only/],
      [["esign", "list"], /^Documents is available to admin accounts only/],
      [["users", "show", "u2"], /^User administration is available to admin accounts only/],
      [["team", "add-user", "--email", "a@example.test", "--name", "A"], /^User administration is available to admin accounts only/],
      [["newsletter", "sync", "sheet.csv"], /^CRM is available to admin accounts only/],
      [["secrets", "list"], /^Secrets is available to admin accounts only/],
      [["tokens", "list"], /^API tokens is available to admin accounts only/],
      [["company", "show"], /^Company settings is available to admin accounts only/],
      [["bookkeeping"], /^Bookkeeping is available to admin accounts only/],
      [["bookkeeping", "--help"], /^Bookkeeping is available to admin accounts only/],
      [["help", "bookkeeping"], /^Bookkeeping is available to admin accounts only/],
    ];
    for (const [argv, expected] of cases) {
      const io = captureIo();
      assert.equal(await run(argv, io), 3, argv.join(" "));
      assert.equal(io.errors.length, 1, `${argv.join(" ")} prints one line`);
      assert.match(io.errors[0], expected);
      assert.equal(io.errors[0].includes("\n"), false);
      assert.deepEqual(io.out, []);
    }
    assert.deepEqual(calls, []);
  });

  test("--json reports the refusal in the usual error shape", async () => {
    signInAs("operator");
    const calls = fakePortal();
    const io = captureIo();
    assert.equal(await run(["bookkeeping", "show", "2026-10", "--json"], io), 3);
    const { error } = JSON.parse(io.errors[0]);
    assert.equal(error.exitCode, 3);
    assert.equal(error.code, "admin_only_area");
    assert.equal(error.area, "bookkeeping");
    assert.equal(error.status, undefined, "nothing was sent");
    assert.match(error.message, /^Bookkeeping is available to admin accounts only/);
    assert.deepEqual(calls, []);
  });

  test("the open subcommands of a mixed group still run", async () => {
    signInAs("operator");
    const calls = fakePortal({
      "GET /api/team-members": { teamMembers: [] },
      "GET /api/users": { users: [{ id: "u2", name: "Orin", role: "admin", disabled: false }] },
    });
    assert.equal(await run(["team", "list"], captureIo()), 0);
    const users = captureIo();
    assert.equal(await run(["users", "list"], users), 0);
    assert.match(users.text(), /Orin/);
    assert.deepEqual(calls, ["GET /api/team-members", "GET /api/users"]);
  });

  test("an admin runs the same commands unchanged", async () => {
    signInAs("admin");
    const calls = fakePortal({
      "GET /api/users/u2": { user: { id: "u2", name: "Orin" } },
      "GET /api/email-queue/forecast": { pacing: { dailyLimit: 10, days: [] } },
    });
    assert.equal(await run(["users", "show", "u2"], captureIo()), 0);
    assert.equal(await run(["email-queue", "forecast", "--json"], captureIo()), 0);
    assert.deepEqual(calls, ["GET /api/users/u2", "GET /api/email-queue/forecast"]);
  });

  test("the neighbours of the email queue stay open: the ad-hoc queue and template mail", async () => {
    signInAs("operator");
    const calls = fakePortal({ "GET /api/queue": { items: [] } });
    assert.equal(await run(["queue", "list", "--json"], captureIo()), 0);
    assert.deepEqual(calls, ["GET /api/queue"]);
    const help = captureIo();
    assert.equal(await run(["--help"], help), 0);
    for (const name of ["queue", "email", "erasure"]) assert.ok(listed(help.text(), name), `${name} is listed`);
    assert.equal(listed(help.text(), "email-queue"), false);
  });
});

describe("a server admin_only_area refusal", () => {
  const refusal = { status: 403, body: { error: "Finance is available to admin accounts only", code: "admin_only_area", area: "finance" } };

  test("renders as the same clear line when the role is unknown", async () => {
    process.env.DATAOPS_TOKEN = "dops_synthetic";
    const calls = fakePortal({ "GET /api/tuition": refusal });
    const io = captureIo();
    assert.equal(await run(["tuition", "list"], io), 3);
    assert.deepEqual(calls, ["GET /api/tuition"]);
    assert.deepEqual(io.errors, ["Finance is available to admin accounts only. `dataops whoami` shows your account and role."]);
  });

  test("does not repeat a stale cached admin role", async () => {
    signInAs("admin");
    fakePortal({ "GET /api/tuition": refusal });
    const io = captureIo();
    assert.equal(await run(["tuition", "list"], io), 3);
    assert.equal(io.errors.length, 1);
    assert.doesNotMatch(io.errors[0], /role admin/);
  });

  test("renders the email queue's refusal for a credential with no cached role", async () => {
    process.env.DATAOPS_TOKEN = "dops_synthetic";
    const calls = fakePortal({
      "GET /api/email-queue/forecast": { status: 403, body: { error: "Email queue is available to admin accounts only", code: "admin_only_area", area: "email-queue" } },
    });
    const io = captureIo();
    assert.equal(await run(["email-queue", "forecast"], io), 3);
    assert.deepEqual(calls, ["GET /api/email-queue/forecast"]);
    assert.deepEqual(io.errors, ["Email queue is available to admin accounts only. `dataops whoami` shows your account and role."]);
  });

  test("names the account when an open command reaches a closed API", async () => {
    signInAs("operator");
    fakePortal({ "GET /api/sponsor-crm/deals": { ...refusal, body: { error: "CRM is available to admin accounts only", code: "admin_only_area", area: "crm" } } });
    const io = captureIo();
    assert.equal(await run(["api", "GET", "/api/sponsor-crm/deals"], io), 3);
    assert.deepEqual(io.errors, ["CRM is available to admin accounts only (signed in as val@example.test, role operator)."]);
  });

  test("--json keeps status, code and area", async () => {
    process.env.DATAOPS_TOKEN = "dops_synthetic";
    fakePortal({ "GET /api/tuition": refusal });
    const io = captureIo();
    assert.equal(await run(["tuition", "list", "--json"], io), 3);
    const { error } = JSON.parse(io.errors[0]);
    assert.deepEqual(
      { status: error.status, code: error.code, area: error.area, exitCode: error.exitCode },
      { status: 403, code: "admin_only_area", area: "finance", exitCode: 3 },
    );
    assert.match(error.message, /^Finance is available to admin accounts only/);
  });

  test("any other 403 keeps the generic rendering", async () => {
    process.env.DATAOPS_TOKEN = "dops_synthetic";
    fakePortal({ "GET /api/tuition": { status: 403, body: { error: "Forbidden" } } });
    const io = captureIo();
    assert.equal(await run(["tuition", "list"], io), 3);
    assert.equal(io.errors[0], "error: Forbidden");
    assert.match(io.errors[1], /Your role does not allow this/);
  });
});

describe("the cached role", () => {
  test("whoami refreshes it without touching the tokens", async () => {
    signInAs("admin");
    fakePortal({ "GET /api/me": { user: { id: "u1", name: "Val", email: "val@example.test", role: "operator" } } });
    assert.equal(cachedViewer().restricted, false);
    assert.equal(await run(["whoami"], captureIo()), 0);
    assert.deepEqual(cachedViewer(), { email: "val@example.test", role: "operator", restricted: true });
    const stored = resolveProfile();
    assert.equal(stored.accessToken, "synthetic-access-token");
    assert.equal(stored.refreshToken, "synthetic-refresh-token");

    // And back: a promoted account gets everything again after whoami.
    fakePortal({ "GET /api/me": { user: { id: "u1", name: "Val", email: "val@example.test", role: "admin" } } });
    assert.equal(await run(["whoami"], captureIo()), 0);
    assert.equal(cachedViewer().restricted, false);
  });

  test("whoami leaves an agent token's stored profile alone", async () => {
    saveProfile(PORTAL, { kind: "agent", token: "dops_synthetic", tokenId: "t1", user: { id: "u1" } });
    fakePortal({ "GET /api/me": { user: { id: "u1", name: "Val", email: "val@example.test", role: "operator" }, apiToken: { id: "t1", label: "x", scopes: [] } } });
    assert.equal(await run(["whoami"], captureIo()), 0);
    assert.deepEqual(resolveProfile().user, { id: "u1" });
  });
});

describe("the admin-only table", () => {
  test("names real command groups, subcommands and areas", () => {
    for (const [group, entry] of Object.entries(ADMIN_ONLY_COMMANDS)) {
      assert.ok(FAMILIES[group], `${group} is a command group`);
      assert.ok(ADMIN_AREAS[entry.area], `${group} names a known area`);
      for (const subcommand of entry.only || []) {
        assert.ok(FAMILIES[group].commands?.[subcommand], `${group} ${subcommand} exists`);
      }
    }
  });

  // Top-level functions of a source file that name a closed API prefix;
  // "<module>" is the text outside any function.
  function closedCallSites(file) {
    const closed = new RegExp(`/api/(${closedPrefixes().map((prefix) => prefix.slice("/api/".length)).join("|")})(?![\\w-])`);
    const sites = new Set();
    let current = "<module>";
    for (const line of readFileSync(path.join(SRC, file), "utf8").split("\n")) {
      const declared = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/.exec(line);
      if (declared) current = declared[1];
      if (closed.test(line)) sites.add(current);
      if (line.startsWith("}")) current = "<module>";
    }
    return [...sites];
  }

  function sourceFiles(dir = "") {
    return readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap((entry) => {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(relative);
      return entry.name.endsWith(".mjs") ? [relative] : [];
    });
  }

  test("every source that calls a closed API is covered by it", async () => {
    const scanned = sourceFiles().filter((file) => file !== "adminAreas.mjs");
    const withClosedCalls = scanned.filter((file) => closedCallSites(file).length);
    assert.ok(withClosedCalls.length > 10, "the scan finds the closed call sites");
    for (const file of withClosedCalls) {
      const entry = CLOSED_API_SOURCES[file];
      assert.ok(entry, `${file} calls a closed API (${closedCallSites(file).join(", ")}): add its commands to ADMIN_ONLY_COMMANDS and the file to CLOSED_API_SOURCES in src/adminAreas.mjs`);
      if (entry.groups) {
        for (const group of entry.groups) {
          assert.ok(ADMIN_ONLY_COMMANDS[group] && !ADMIN_ONLY_COMMANDS[group].only, `${file}: ${group} must be a wholly admin-only group`);
        }
        continue;
      }
      const module = await import(new URL(file, new URL("../src/", import.meta.url)));
      for (const site of closedCallSites(file)) {
        const mapping = entry.functions[site];
        assert.ok(mapping, `${file}: ${site} calls a closed API; map it in CLOSED_API_SOURCES to its admin-only command or to { open: reason }`);
        if (Array.isArray(mapping.via)) {
          assert.ok(mapping.via.length, `${file}: ${site} names the admin-only commands that reach it`);
          for (const command of mapping.via) {
            const [group, subcommand] = command.split(" ");
            assert.ok(FAMILIES[group]?.commands?.[subcommand], `${file}: ${command} exists`);
            assert.ok(ADMIN_ONLY_COMMANDS[group]?.only?.includes(subcommand), `${file}: ${command} must be admin-only`);
          }
          continue;
        }
        if (typeof mapping !== "string") {
          assert.ok(mapping.open, `${file}: ${site} needs a reason to stay open`);
          continue;
        }
        const [group, subcommand] = mapping.split(" ");
        assert.ok(ADMIN_ONLY_COMMANDS[group]?.only?.includes(subcommand), `${file}: ${mapping} must be admin-only`);
        assert.equal(FAMILIES[group].commands[subcommand], module[site], `${file}: ${mapping} is handled by ${site}`);
      }
    }
    for (const file of Object.keys(CLOSED_API_SOURCES)) {
      assert.ok(withClosedCalls.includes(file), `${file} no longer calls a closed API; remove it from CLOSED_API_SOURCES`);
    }
  });

  test("every command group handled by a wholly closed module is in the table", async () => {
    // Catches a new FAMILIES name pointed at an already-closed module.
    const closedHandlers = new Map();
    for (const [file, entry] of Object.entries(CLOSED_API_SOURCES)) {
      if (!entry.groups || !file.startsWith("commands/")) continue;
      const module = await import(new URL(file, new URL("../src/", import.meta.url)));
      for (const value of Object.values(module)) if (typeof value === "function") closedHandlers.set(value, file);
    }
    for (const [group, family] of Object.entries(FAMILIES)) {
      for (const [subcommand, handler] of Object.entries(family.commands || { run: family.run })) {
        const file = closedHandlers.get(handler);
        if (!file) continue;
        assert.ok(ADMIN_ONLY_COMMANDS[group] && !ADMIN_ONLY_COMMANDS[group].only, `${group} ${subcommand} is handled by ${file}, so ${group} must be admin-only`);
      }
    }
  });
});

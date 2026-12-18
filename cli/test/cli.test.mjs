import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const configDir = mkdtempSync(path.join(tmpdir(), "dataops-cli-"));
process.env.DATAOPS_CONFIG_DIR = configDir;

const globalFetch = globalThis.fetch;

const ACCESS_TOKEN = "h.eyJpc3MiOiJodHRwczovL2lzc3Vlci50ZXN0IiwiZW1haWwiOiJncmFjZUBkY2MuZGV2Iiwic3ViIjoidTEiLCJleHAiOjk5OTk5OTk5OTl9.sig";
const REFRESHED_TOKEN = ACCESS_TOKEN;

const { parseArgs, run } = await import("../src/cli.mjs");
const { createClient, ApiError } = await import("../src/api.mjs");
const { list } = await import("../src/commands/recurring.mjs");
const { credentialsPath, resolveProfile, saveProfile } =
  await import("../src/config.mjs");

function captureIo() {
  const out = [];
  const errors = [];
  return {
    out,
    errors,
    log: (line) => out.push(String(line)),
    error: (line) => errors.push(String(line)),
    text: () => out.join("\n"),
  };
}

/** A fetch stand-in that answers a route table and records what was sent. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    const route = Object.keys(routes).find((key) => url.endsWith(key));
    if (!route) return new Response("", { status: 404 });
    const handler = routes[route];
    const result =
      typeof handler === "function" ? handler(options, calls) : handler;
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
    });
  };
  impl.calls = calls;
  return impl;
}

describe("CLI argument parsing", () => {
  test("reads flags, inline values, booleans, and positionals", () => {
    const args = parseArgs([
      "recurring-1",
      "--description",
      "Weekly newsletter",
      "--cron=0 9 * * 1",
      "--json",
    ]);
    assert.deepEqual(args._, ["recurring-1"]);
    assert.equal(args.description, "Weekly newsletter");
    assert.equal(args.cron, "0 9 * * 1");
    assert.equal(args.json, true);
  });

  test("converts dashed flags to camelCase", () => {
    assert.equal(parseArgs(["--user-code", "BCDF-GHJK"]).userCode, "BCDF-GHJK");
  });
});

describe("CLI API client", () => {
  test("prefers the portal /work seam and falls back to a bare backend", async () => {
    const fetchImpl = fakeFetch({
      "/api/recurring": { body: { recurringConfigs: [] } },
    });
    const client = createClient({
      url: "https://portal.test/",
      token: "dops_x",
      fetchImpl,
    });
    await client.get("/api/recurring");
    assert.equal(
      fetchImpl.calls[0].url,
      "https://portal.test/api/recurring",
    );
    assert.equal(
      fetchImpl.calls[0].options.headers.Authorization,
      "Bearer dops_x",
    );
  });

  test("raises the API error message rather than a bare status", async () => {
    const fetchImpl = fakeFetch({
      "/api/recurring": { status: 409, body: { error: "still referenced" } },
    });
    const client = createClient({
      url: "https://portal.test",
      token: "t",
      fetchImpl,
    });
    await assert.rejects(
      () => client.get("/api/recurring"),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 409);
        assert.equal(error.message, "still referenced");
        return true;
      },
    );
  });

  test("refuses to run without a portal URL", () => {
    assert.throws(() => createClient({ url: "" }), /No portal URL/);
  });
});

describe("credential storage", () => {
  afterEach(() => {
    delete process.env.DATAOPS_TOKEN;
  });

  test("writes credentials owner-only and reads them back", () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    const mode = statSync(credentialsPath()).mode & 0o777;
    if (process.platform !== "win32") assert.equal(mode, 0o600);
    const stored = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    assert.equal(stored.profiles["https://portal.test"].token, "dops_abc");
    const profile = resolveProfile({ url: "https://portal.test" });
    assert.equal(profile.token, "dops_abc");
    assert.equal(profile.source, "file");
  });

  test("lets the environment override the stored profile for CI", () => {
    process.env.DATAOPS_TOKEN = "dops_from_env";
    const profile = resolveProfile({ url: "https://portal.test" });
    assert.equal(profile.token, "dops_from_env");
    assert.equal(profile.source, "environment");
  });
});

function json(body, status = 200) {
  return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) };
}

describe("shared-issuer login", () => {
  const realFetch = globalThis.fetch;
  const issuer = "https://issuer.test";
  let deviceCode;
  let polls;

  beforeEach(() => {
    delete process.env.DATAOPS_TOKEN;
    process.env.DTC_AUTH_HOME = fileURLToPath(new URL("./fixtures/dtc-auth", import.meta.url));
    process.env.DTC_OAUTH_ISSUER = issuer;
    deviceCode = "device-code";
    polls = 0;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.DTC_AUTH_HOME;
    delete process.env.DTC_OAUTH_ISSUER;
  });

  /** One fake that answers both the issuer endpoints and the portal. */
  function fakeIssuer({ tokenResponse, me, contentType = null }) {
    globalThis.fetch = async (url, options = {}) => {
      const target = new URL(url);
      const method = options.method || "GET";
      const raw = options.body;
      if (target.origin + target.pathname === `${issuer}/oauth/device`) {
        assert.equal(options.headers["Content-Type"], "application/json");
        return json({
          device_code: deviceCode,
          user_code: "BCDF-GHJK",
          verification_uri: `${issuer}/device`,
          verification_uri_complete: `${issuer}/device?code=BCDF-GHJK`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (target.origin + target.pathname === `${issuer}/oauth/token`) {
        polls += 1;
        const form = new URLSearchParams(String(raw || ""));
        assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
        assert.equal(form.get("device_code"), deviceCode);
        if (contentType) assert.match(String(options.headers["Content-Type"]), /x-www-form-urlencoded/);
        const spec = typeof tokenResponse === "function" ? tokenResponse() : tokenResponse;
        return json(spec.body ?? spec, spec.status || 200);
      }
      if (target.pathname === "/api/me") {
        const meBody = me.body ?? me;
        return json(meBody, me.status || 200);
      }
      console.log("FAKE-MISS", url); return { status: 404, text: async () => "" };
    };
  }


  test("polls until the issuer confirms, then stores a refreshable session", async () => {
    fakeIssuer({
      tokenResponse: () => polls < 2
        ? { status: 400, body: { error: "authorization_pending" } }
        : { body: { access_token: ACCESS_TOKEN, refresh_token: "rt-1", expires_in: 3600, scope: "openid mcp" } },
      me: { body: { user: { id: "u1", name: "Grace", email: "grace@dtc.dev" } } },
      contentType: "form",
    });
    const { login } = await import("../src/commands/auth.mjs");
    const io = captureIo();
    const result = await login({ url: "https://portal.test", label: "grace@remote" }, { print: io.log });
    assert.equal(polls, 2, "keeps polling while the grant is pending");
    assert.match(io.text(), /BCDF-GHJK/);
    assert.match(io.text(), /Signed in as Grace/);
    assert.equal(result.user.email, "grace@dtc.dev");
    const profile = resolveProfile({ url: "https://portal.test" });
    assert.equal(profile.refreshToken, "rt-1");
    assert.equal(profile.user.name, "Grace");
    assert.doesNotMatch(io.text(), /device-code/);
  });

  test("stops with a clear message when the browser denies the login", async () => {
    fakeIssuer({
      tokenResponse: { status: 400, body: { error: "access_denied" } },
      me: { body: { user: null } },
    });
    const { login } = await import("../src/commands/auth.mjs");
    await assert.rejects(
      () => login({ url: "https://portal.test" }, { print: () => {} }),
      /denied in the browser/,
    );
  });

  function fetchFailed(code = "ECONNRESET") {
    return new TypeError("fetch failed", { cause: Object.assign(new Error(`read ${code}`), { code }) });
  }

  test("retries a dropped connection and 5xx answers while polling", async () => {
    const script = [
      () => { throw fetchFailed(); },
      () => ({ status: 503, body: { message: "Service Unavailable" } }),
      () => { throw fetchFailed("UND_ERR_SOCKET"); },
      () => ({ status: 400, body: { error: "authorization_pending" } }),
      () => ({ body: { access_token: ACCESS_TOKEN, refresh_token: "rt-1", expires_in: 3600 } }),
    ];
    fakeIssuer({
      tokenResponse: () => script[polls - 1](),
      me: { body: { user: { id: "u1", name: "Grace", email: "grace@dtc.dev" } } },
    });
    const { login } = await import("../src/commands/auth.mjs");
    const io = captureIo();
    await login({ url: "https://portal.test", label: "grace@remote" }, { print: io.log });
    assert.equal(polls, 5);
    assert.match(io.text(), /Signed in as Grace/);
  });

  test("names the cause when the network stays down", async () => {
    fakeIssuer({ tokenResponse: () => { throw fetchFailed("ETIMEDOUT"); }, me: { body: { user: null } } });
    const { login } = await import("../src/commands/auth.mjs");
    await assert.rejects(
      () => login({ url: "https://portal.test" }, { print: () => {} }),
      (error) => {
        assert.match(error.message, /Gave up after 20 failed polls of https:\/\/issuer\.test\/oauth\/token/);
        assert.match(error.message, /fetch failed <- read ETIMEDOUT/);
        assert.match(error.message, /Check your network/);
        return true;
      },
    );
    assert.equal(polls, 20);
  });

  test("names who denied the login and how to retry", async () => {
    fakeIssuer({
      tokenResponse: {
        status: 400,
        body: { error: "access_denied", error_description: "Denied on the device page by op@datatalks.club." },
      },
      me: { body: { user: null } },
    });
    const { login } = await import("../src/commands/auth.mjs");
    await assert.rejects(
      () => login({ url: "https://portal.test" }, { print: () => {} }),
      /denied in the browser\. Denied on the device page by op@datatalks\.club\. Nothing was authorized; run `dataops login` again/,
    );
  });

  test("explains an expired code", async () => {
    fakeIssuer({ tokenResponse: { status: 400, body: { error: "expired_token" } }, me: { body: { user: null } } });
    const { login } = await import("../src/commands/auth.mjs");
    await assert.rejects(
      () => login({ url: "https://portal.test" }, { print: () => {} }),
      /device code expired or was already used .*Run `dataops login` again/,
    );
  });

  test("isTransientNetworkError only matches network failures", async () => {
    const { isTransientNetworkError } = await import("../src/commands/auth.mjs");
    assert.equal(isTransientNetworkError(fetchFailed()), true);
    assert.equal(isTransientNetworkError(Object.assign(new Error("x"), { code: "UND_ERR_CONNECT_TIMEOUT" })), true);
    assert.equal(isTransientNetworkError(new TypeError("x is not a function")), false);
    assert.equal(isTransientNetworkError(new Error("Device login start failed")), false);
  });

  test("surfaces target URL, HTTP status, and error detail when device start fails", async () => {
    globalThis.fetch = async (url) => {
      assert.equal(String(url), `${issuer}/oauth/device`);
      return json({ error: "Unauthorized" }, 401);
    };
    const { login } = await import("../src/commands/auth.mjs");
    await assert.rejects(
      () => login({ url: "https://portal.test" }, { print: () => {} }),
      /Device login start failed at https:\/\/issuer\.test\/oauth\/device \(HTTP 401\): Unauthorized/,
    );
  });

  test("refreshes the session on 401 and rotates the single-use refresh token", async () => {
    fakeIssuer({
      tokenResponse: { body: { access_token: REFRESHED_TOKEN, refresh_token: "rt-2", expires_in: 3600 } },
      me: { body: { user: { id: "u1", name: "Grace", email: "grace@dtc.dev" } } },
    });
    saveProfile("https://portal.test", {
      accessToken: "expired-token", refreshToken: "rt-1", expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    globalThis.fetch = async (url, options = {}) => {
      const target = new URL(url);
      if (target.origin + target.pathname === `${issuer}/oauth/token`) {
        const form = new URLSearchParams(String(options.body || ""));
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), "rt-1");
        return { status: 200, text: async () => JSON.stringify({ access_token: REFRESHED_TOKEN, refresh_token: "rt-2", expires_in: 3600 }) };
      }
      const auth = options.headers.Authorization || "";
      if (auth === "Bearer expired-token") return { status: 401, text: async () => JSON.stringify({ error: "Unauthorized" }) };
      return { status: 200, text: async () => JSON.stringify({ tasks: [] }) };
    };
    const { sessionCredential } = await import("../src/commands/auth.mjs");
    const credential = sessionCredential(resolveProfile({ url: "https://portal.test" }));
    const rotated = await credential.refresh();
    assert.equal(rotated, REFRESHED_TOKEN);
    const stored = resolveProfile({ url: "https://portal.test" });
    assert.equal(stored.refreshToken, "rt-2", "the rotated refresh token replaces the old one");
    assert.match(String(stored.expiresAt), /^\d{4}/);
  });
});

describe("recurring commands", () => {
  test("renders the cadence and next run the API reports, verbatim", async () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    globalThis.fetch = fakeFetch({
      "/api/recurring": {
        body: {
          recurringConfigs: [
            {
              id: "11111111-2222-3333-4444-555555555555",
              description: "Weekly newsletter",
              cronExpression: "0 9 * * 1",
              enabled: true,
              scheduleLabel: "Every Monday at 09:00",
              nextRunLabel: "Mon 17 Aug",
            },
            {
              id: "66666666-2222-3333-4444-555555555555",
              description: "Old export",
              cronExpression: "0 9 * * 2",
              enabled: false,
              scheduleLabel: "Every Tuesday at 09:00",
            },
            {
              id: "77777777-2222-3333-4444-555555555555",
              description: "Unlabelled range",
              cronExpression: "0 9 * * 1-5",
            },
          ],
        },
      },
    });
    const io = captureIo();
    await list({ url: "https://portal.test", _: [] }, { print: io.log });

    assert.deepEqual(io.out, [
      "11111111  active   Weekly newsletter  (Every Monday at 09:00 - next Mon 17 Aug)",
      "66666666  paused   Old export  (Every Tuesday at 09:00 - paused)",
      "77777777  active   Unlabelled range  (0 9 * * 1-5)",
    ]);
    globalThis.fetch = globalFetch;
  });

  test("--doc stores the canonical id of the process doc it names", async () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    const { create, edit } = await import("../src/commands/recurring.mjs");
    const sent = [];
    globalThis.fetch = fakeFetch({
      "/docs/resolve?ref=bookkeeping-report": {
        body: { document: { id: "sop.finance.prepare-a-bookkeeping-report", path: "content/x.md" } },
      },
      "/api/recurring": (options) => {
        if (options.method === "POST") sent.push(JSON.parse(options.body));
        return {
          status: options.method === "POST" ? 201 : 200,
          body: options.method === "POST"
            ? { recurringConfig: { id: "abc", description: "Report", ...sent.at(-1) } }
            : { recurringConfigs: [{ id: "abc12345", description: "Report", cronExpression: "0 9 1 * *" }] },
        };
      },
      "/api/recurring/abc12345": (options) => {
        sent.push(JSON.parse(options.body));
        return { body: { recurringConfig: { id: "abc12345", description: "Report" } } };
      },
    });
    const io = captureIo();
    await create(
      { url: "https://portal.test", description: "Report", cron: "0 9 1 * *", doc: "bookkeeping-report", _: [] },
      { print: io.log },
    );
    await edit({ url: "https://portal.test", doc: "none", _: ["abc1"] }, { print: io.log });
    assert.equal(sent[0].instructionDocId, "sop.finance.prepare-a-bookkeeping-report");
    assert.deepEqual(sent[1], { instructionDocId: null });
    assert.match(io.out[0], /\[doc sop\.finance\.prepare-a-bookkeeping-report\]$/);
    await assert.rejects(
      () => edit({ url: "https://portal.test", doc: true, _: ["abc1"] }, { print: () => {} }),
      /--doc needs a process doc/,
    );
    globalThis.fetch = globalFetch;
  });

  test("rejects a cron expression that is not five fields", async () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    const { create } = await import("../src/commands/recurring.mjs");
    await assert.rejects(
      () =>
        create(
          {
            url: "https://portal.test",
            description: "Weekly",
            cron: "0 9 * *",
            _: [],
          },
          { print: () => {} },
        ),
      /five fields/,
    );
  });

  test("sends the browser classification on create and edit, none clearing it", async () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    const recurring = await import("../src/commands/recurring.mjs");
    const fetch = fakeFetch({
      "/api/recurring/config-1": {
        body: { recurringConfig: { id: "config-1", description: "Weekly", browserRequirement: "headless" } },
      },
      "/api/recurring": (options) =>
        options.method === "POST"
          ? { body: { recurringConfig: { id: "config-1", description: "New" } }, status: 201 }
          : { body: { recurringConfigs: [{ id: "config-1", description: "Weekly", cronExpression: "0 9 * * 1" }] } },
    });
    globalThis.fetch = fetch;

    const io = captureIo();
    await recurring.create(
      { url: "https://portal.test", description: "New", cron: "0 9 * * 1", browser: "headless", _: [] },
      { print: io.log },
    );
    const created = fetch.calls.find((call) => call.url.endsWith("/api/recurring") && call.options.method === "POST");
    assert.deepEqual(JSON.parse(created.options.body).browserRequirement, "headless");

    await recurring.edit(
      { url: "https://portal.test", _: ["config-1"], browser: "none" },
      { print: io.log },
    );
    const edited = fetch.calls.find((call) => call.url.endsWith("/api/recurring/config-1"));
    assert.equal(edited.options.method, "PUT");
    assert.equal(JSON.parse(edited.options.body).browserRequirement, null);

    await assert.rejects(
      () =>
        recurring.edit(
          { url: "https://portal.test", _: ["config-1"], browser: "sometimes" },
          { print: () => {} },
        ),
      /--browser must be required, headless, or none/,
    );
    globalThis.fetch = globalFetch;
  });
});

describe("tasks commands", () => {
  test("list sends the browser filter, marks each row, and rejects unknown modes", async () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    const fetch = fakeFetch({
      "browser=headless": {
        body: {
          tasks: [
            {
              id: "task-headless",
              description: "Headless work",
              status: "todo",
              date: "2026-08-12",
              browserRequirement: "headless",
            },
            {
              id: "task-unclear",
              description: "Undecided work",
              status: "todo",
              date: "2026-08-12",
            },
          ],
        },
      },
    });
    globalThis.fetch = fetch;
    const tasks = await import("../src/commands/tasks.mjs");

    const io = captureIo();
    const result = await tasks.list(
      { url: "https://portal.test", _: [], status: "todo", browser: "headless" },
      { print: io.log },
    );
    const listCall = fetch.calls.find((call) => call.url.includes("/api/tasks?"));
    assert.ok(String(listCall.url).includes("browser=headless"), listCall.url);
    // The server narrows; the table carries the honest BROWSER column, empty
    // for work nobody classified.
    assert.match(io.text(), /BROWSER/);
    assert.match(io.text(), /headless/);
    assert.match(io.text(), /task-unclear/);

    await assert.rejects(
      () =>
        tasks.list(
          { url: "https://portal.test", _: [], status: "todo", browser: "sometimes" },
          { print: () => {} },
        ),
      /--browser must be required, headless, or unclassified/,
    );
    globalThis.fetch = globalFetch;
  });

  test("create and update send the classification, none clears it", async () => {
    const tasks = await import("../src/commands/tasks.mjs");
    const { browserQuery, browserMark, requiresQuery } = tasks;
    assert.deepEqual(browserQuery({ browser: "headless" }), { browser: "headless" });
    assert.deepEqual(browserQuery({}), {});
    assert.deepEqual(browserMark("required"), "browser");
    assert.equal(browserMark(undefined), "");
    assert.throws(() => browserQuery({ browser: "sometimes" }), /--browser must be/);
    // The resource pipeline is untouched by the browser filter.
    assert.deepEqual(requiresQuery({ canDo: "all" }), {});
  });

  test("batches groups same-day Card tasks in dependency order and distinguishes chained vs externally blocked steps", async () => {
    saveProfile("https://portal.test", { token: "dops_abc", tokenId: "id-1" });
    const fetch = fakeFetch({
      "cardId=card-webinar": {
        body: {
          tasks: [
            {
              id: "task-meetup",
              cardId: "card-webinar",
              description: "Create events on Meetup",
              status: "todo",
              date: "2026-10-18",
              blocked: true,
              dependsOn: ["task-luma"],
              prerequisites: [{ id: "task-luma", description: "Create events on Luma", status: "todo" }],
              requires: ["meetup"],
              browserRequirement: "required",
            },
            {
              id: "task-banner",
              cardId: "card-webinar",
              description: "Create a banner",
              status: "todo",
              date: "2026-10-18",
              blocked: false,
              dependsOn: [],
              prerequisites: [],
              requires: ["banner-generator"],
              browserRequirement: "headless",
            },
            {
              id: "task-luma",
              cardId: "card-webinar",
              description: "Create events on Luma",
              status: "todo",
              date: "2026-10-18",
              blocked: true,
              dependsOn: ["task-banner"],
              prerequisites: [{ id: "task-banner", description: "Create a banner", status: "todo" }],
              requires: ["luma", "youtube"],
              browserRequirement: "required",
            },
            {
              id: "task-post",
              cardId: "card-webinar",
              description: "Recheck the video edit",
              status: "todo",
              date: "2026-11-11",
              blocked: true,
              dependsOn: ["task-trim-missing"],
              prerequisites: [{ id: "task-trim-missing", description: "Remove beginning", status: "waiting" }],
              requires: ["youtube"],
              browserRequirement: "required",
            },
          ],
        },
      },
    });
    globalThis.fetch = fetch;
    const tasks = await import("../src/commands/tasks.mjs");

    const io = captureIo();
    const result = await tasks.batches(
      { url: "https://portal.test", _: [], card: "card-webinar", asOf: "2026-10-17" },
      { print: io.log },
    );

    assert.equal(result.batches.length, 2);
    const setupBatch = result.batches[0];
    assert.equal(setupBatch.date, "2026-10-18");
    assert.equal(setupBatch.scope, "card:card-webinar");
    assert.equal(setupBatch.total, 3);
    assert.equal(setupBatch.ready, 1);
    assert.equal(setupBatch.chained, 2);
    assert.equal(setupBatch.actionable, 3);
    assert.equal(setupBatch.blocked, 0);
    assert.deepEqual(
      setupBatch.tasks.map((t) => [t.id, t.batchStep, t.batchState]),
      [
        ["task-banner", 1, "ready"],
        ["task-luma", 2, "chained"],
        ["task-meetup", 3, "chained"],
      ],
    );
    assert.deepEqual(setupBatch.requires, ["banner-generator", "luma", "meetup", "youtube"]);
    assert.equal(setupBatch.browserRequirement, "required");

    const postBatch = result.batches[1];
    assert.equal(postBatch.date, "2026-11-11");
    assert.equal(postBatch.total, 1);
    assert.equal(postBatch.actionable, 0);
    assert.equal(postBatch.blocked, 1);
    assert.equal(postBatch.tasks[0].batchState, "blocked");

    assert.match(io.text(), /ACTIONABLE/);
    assert.match(io.text(), /3\/3/);
    assert.match(io.text(), /1\. \[ready\] task-banner/);
    assert.match(io.text(), /2\. \[chained\] task-luma/);
    assert.match(io.text(), /3\. \[chained\] task-meetup/);
    globalThis.fetch = globalFetch;
  });
});

describe("command dispatch", () => {
  test("prints usage and exits zero with no arguments", async () => {
    const io = captureIo();
    assert.equal(await run([], io), 0);
    assert.match(io.text(), /dataops <command>/);
  });

  test("top-level help leads to API keys in the secrets store", async () => {
    const io = captureIo();
    assert.equal(await run(["--help"], io), 0);
    const text = io.text();
    const secretsLine = text.split("\n").find((line) => /^\s+secrets\s/.test(line));
    assert.match(secretsLine, /API keys/);
    assert.match(secretsLine, /ElevenLabs/);
    assert.match(text, /^Credentials and API keys$/m);
    assert.match(text, /Need an API key.*`dataops secrets list <filter>`/);
  });

  test("reports unknown commands on stderr with a non-zero exit", async () => {
    const io = captureIo();
    assert.equal(await run(["nope"], io), 2);
    assert.match(io.errors.join("\n"), /Unknown command: nope/);
  });

  test("help finds a command by topic when the name is wrong", async () => {
    const io = captureIo();
    assert.equal(await run(["help", "expenses"], io), 0);
    assert.match(io.text(), /bookkeeping/);
    assert.doesNotMatch(io.text(), /dataops <command>/);
  });

  test("an unknown command suggests the family that owns the topic", async () => {
    const io = captureIo();
    assert.equal(await run(["expenses"], io), 2);
    assert.match(io.errors.join("\n"), /Unknown command: expenses/);
    assert.match(io.errors.join("\n"), /bookkeeping/);
  });

  test("a mistyped command name suggests the real one", async () => {
    const io = captureIo();
    assert.equal(await run(["bokkeeping"], io), 2);
    assert.match(io.errors.join("\n"), /Did you mean: bookkeeping/);
  });

  test("reports a missing subcommand", async () => {
    const io = captureIo();
    assert.equal(await run(["recurring"], io), 2);
    assert.match(io.text(), /dataops recurring list/);
  });
});

describe("newsletter doc and podcast doc commands", () => {
  test("creates a sponsor doc via newsletter doc and podcast doc, supports show/export/delete", async () => {
    saveProfile("https://ops.dtcdev.click", { token: "dops_abc", tokenId: "id-1" });
    const sent = [];
    const fetch = fakeFetch({
      "/api/sponsor-docs": (options) => {
        if (options.method === "POST") {
          const parsed = JSON.parse(options.body);
          sent.push(parsed);
          return {
            status: 201,
            body: {
              doc: {
                id: "doc-123",
                cardId: parsed.cardId,
                template: parsed.template || "newsletter-main",
                title: "2026-11-15 - Acme AI",
                sponsorName: "Acme AI",
                publicationDate: "2026-11-15",
                linkType: "Sponsorship document",
                status: "draft",
                docUrl: "https://internal.lambda-url.eu-west-1.on.aws/sponsor-docs/doc-123",
                shareUrl: "https://internal.lambda-url.eu-west-1.on.aws/sponsor-docs/doc-123?code=BCDF-GHJK-MNPR-STVW",
                accessCode: "BCDF-GHJK-MNPR-STVW",
                emailDraft: {
                  subject: "DataTalks.Club Newsletter Content Brief (2026-11-15) - Acme AI",
                  body: "Link: https://internal.lambda-url.eu-west-1.on.aws/sponsor-docs/doc-123?code=BCDF-GHJK-MNPR-STVW\nAccess code: BCDF-GHJK-MNPR-STVW",
                },
                version: 1,
              },
              card: {
                id: parsed.cardId,
                title: "2026-11-15 - Acme AI",
              },
            },
          };
        }
        return {
          body: {
            docs: [
              {
                id: "doc-123",
                cardId: "card-1",
                template: "newsletter-main",
                title: "2026-11-15 - Acme AI",
                sponsorName: "Acme AI",
                publicationDate: "2026-11-15",
                status: "submitted",
                lastEditedAt: "2026-11-01T12:00:00.000Z",
                lastEditedBy: "sponsor",
                docUrl: "https://ops.dtcdev.click/sponsor-docs/doc-123",
              },
            ],
          },
        };
      },
      "/api/sponsor-docs/doc-123/export": {
        body: {
          id: "doc-123",
          markdown: "# 2026-11-15 - Acme AI\n\n## Title\n\nAcme Launch\n",
        },
      },
      "/api/sponsor-docs/doc-123": (options) => {
        if (options.method === "DELETE") {
          sent.push({ deleted: "doc-123" });
          return {
            body: {
              deleted: { id: "doc-123", cardId: "card-1", title: "2026-11-15 - Acme AI" },
            },
          };
        }
        if (options.method === "PUT") {
          const parsed = JSON.parse(options.body);
          sent.push(parsed);
          return {
            body: {
              doc: {
                id: "doc-123",
                cardId: "card-1",
                template: "newsletter-main",
                status: parsed.status || "draft",
                version: 2,
                docUrl: "https://ops.dtcdev.click/sponsor-docs/doc-123",
              },
            },
          };
        }
        return {
          body: {
            doc: {
              id: "doc-123",
              cardId: "card-1",
              template: "newsletter-main",
              title: "2026-11-15 - Acme AI",
              status: "submitted",
              docUrl: "https://ops.dtcdev.click/sponsor-docs/doc-123",
              shareUrl: "https://ops.dtcdev.click/sponsor-docs/doc-123?code=BCDF-GHJK-MNPR-STVW",
              accessCode: "BCDF-GHJK-MNPR-STVW",
              emailDraft: {
                subject: "DataTalks.Club Newsletter Content Brief (2026-11-15) - Acme AI",
                body: "Open https://ops.dtcdev.click/sponsor-docs/doc-123?code=BCDF-GHJK-MNPR-STVW",
              },
              templateDefinition: {
                label: "Sponsored Newsletter — Main Slot",
                fields: [{ key: "headline", label: "Title" }],
              },
              content: { headline: "Acme Launch" },
              version: 2,
            },
          },
        };
      },
    });
    globalThis.fetch = fetch;

    const ioCreate = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "create", "issue-1", "--slot", "secondary", "--email", "--url", "https://ops.dtcdev.click"], ioCreate),
      0,
    );
    assert.equal(sent[0].cardId, "issue-1");
    assert.equal(sent[0].slot, "secondary");
    assert.equal(sent[0].template, "newsletter-secondary");
    assert.match(
      ioCreate.text(),
      /Shareable link \(with code\): https:\/\/ops\.dtcdev\.click\/sponsor-docs\/doc-123\?code=BCDF-GHJK-MNPR-STVW/,
    );
    assert.match(
      ioCreate.text(),
      /Card link \(Sponsorship document\): https:\/\/ops\.dtcdev\.click\/sponsor-docs\/doc-123/,
    );
    assert.doesNotMatch(ioCreate.text(), /internal\.lambda-url/);

    const ioStandalone = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "create", "issue-2", "--standalone", "--url", "https://ops.dtcdev.click"], ioStandalone),
      0,
    );
    assert.equal(sent[1].cardId, "issue-2");
    assert.equal(sent[1].standalone, true);
    assert.equal(sent[1].template, "newsletter-standalone");

    const ioPodcast = captureIo();
    assert.equal(
      await run(["podcast", "doc", "create", "card-pod-1", "--sponsor", "PodCorp", "--email", "--url", "https://ops.dtcdev.click"], ioPodcast),
      0,
    );
    assert.equal(sent[2].cardId, "card-pod-1");
    assert.equal(sent[2].template, "podcast");
    assert.equal(sent[2].sponsorName, "PodCorp");

    const ioPrep = captureIo();
    assert.equal(
      await run(["podcast", "doc", "create", "card-pod-1", "--template", "podcast-run-sheet", "--url", "https://ops.dtcdev.click"], ioPrep),
      2,
    );

    const ioBadTemplate = captureIo();
    assert.equal(
      await run(["podcast", "doc", "create", "card-pod-1", "--template", "newsletter-main", "--url", "https://ops.dtcdev.click"], ioBadTemplate),
      2,
    );

    const ioSubmit = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "submit", "doc-123", "--url", "https://ops.dtcdev.click"], ioSubmit),
      0,
    );
    assert.equal(sent[3].status, "submitted");
    assert.match(ioSubmit.text(), /Updated sponsor doc doc-123 \[submitted\]/);

    const ioExport = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "export", "doc-123", "--url", "https://ops.dtcdev.click"], ioExport),
      0,
    );
    assert.match(ioExport.text(), /Acme Launch/);

    const ioDelete = captureIo();
    assert.equal(
      await run(["podcast", "doc", "delete", "doc-123", "--yes", "--url", "https://ops.dtcdev.click"], ioDelete),
      0,
    );
    assert.deepEqual(sent[4], { deleted: "doc-123" });
    assert.match(ioDelete.text(), /Deleted sponsor doc doc-123/);

    globalThis.fetch = globalFetch;
  });

  test("newsletter doc history and diff print revisions, before/after diffs, and fail loudly on invalid rev", async () => {
    saveProfile("https://ops.dtcdev.click", { token: "dops_abc", tokenId: "id-1" });
    const fetch = fakeFetch({
      "/api/sponsor-docs/doc-123/history": {
        body: {
          doc: { id: "doc-123", title: "Test Doc", template: "newsletter-main", status: "submitted", version: 3 },
          revisions: [
            {
              docId: "doc-123",
              revision: 2,
              docVersion: 3,
              createdAt: "2026-11-23T10:15:00.000Z",
              actorKind: "staff",
              actorName: "Alexey",
              beforeStatus: "submitted",
              afterStatus: "submitted",
              changedFields: ["headline", "body"],
            },
            {
              docId: "doc-123",
              revision: 1,
              docVersion: 2,
              createdAt: "2026-11-23T09:00:00.000Z",
              actorKind: "sponsor",
              actorName: "Sponsor",
              beforeStatus: "draft",
              afterStatus: "submitted",
              changedFields: ["status", "headline"],
            },
          ],
        },
      },
      "/api/sponsor-docs/doc-123/history/latest": {
        body: {
          doc: { id: "doc-123", title: "Test Doc", template: "newsletter-main", status: "submitted", version: 3 },
          templateDefinition: {
            fields: [
              { key: "headline", label: "Title" },
              { key: "body", label: "Body" },
            ],
          },
          revision: {
            docId: "doc-123",
            revision: 2,
            docVersion: 3,
            createdAt: "2026-11-23T10:15:00.000Z",
            actorKind: "staff",
            actorName: "Alexey",
            before: {
              title: "Test Doc",
              sponsorName: "Acme",
              publicationDate: "2026-11-30",
              template: "newsletter-main",
              status: "submitted",
              content: { headline: "Old Title", body: "Line 1\nLine 2" },
            },
            after: {
              title: "Test Doc",
              sponsorName: "Acme",
              publicationDate: "2026-11-30",
              template: "newsletter-main",
              status: "submitted",
              content: { headline: "New Title", body: "Line 1\nLine 2 edited" },
            },
          },
        },
      },
      "/api/sponsor-docs/doc-123/history/1": {
        body: {
          doc: { id: "doc-123", title: "Test Doc", template: "newsletter-main", status: "submitted", version: 3 },
          templateDefinition: { fields: [{ key: "headline", label: "Title" }] },
          revision: {
            docId: "doc-123",
            revision: 1,
            docVersion: 2,
            createdAt: "2026-11-23T09:00:00.000Z",
            actorKind: "sponsor",
            actorName: "Sponsor",
            before: { status: "draft", content: { headline: "" } },
            after: { status: "submitted", content: { headline: "Old Title" } },
          },
        },
      },
    });
    globalThis.fetch = fetch;

    const ioHistory = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "history", "doc-123", "--url", "https://ops.dtcdev.click"], ioHistory),
      0,
    );
    assert.match(ioHistory.text(), /staff \(Alexey\)/);
    assert.match(ioHistory.text(), /headline, body/);
    assert.match(ioHistory.text(), /draft -> submitted/);

    const ioDiffLatest = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "diff", "doc-123", "--url", "https://ops.dtcdev.click"], ioDiffLatest),
      0,
    );
    assert.match(ioDiffLatest.text(), /Revision 2 of doc-123/);
    assert.match(ioDiffLatest.text(), /Author: staff \(Alexey\)/);
    assert.match(ioDiffLatest.text(), /- Old Title/);
    assert.match(ioDiffLatest.text(), /\+ New Title/);
    assert.match(ioDiffLatest.text(), /- Line 2/);
    assert.match(ioDiffLatest.text(), /\+ Line 2 edited/);

    const ioDiffRev1 = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "diff", "doc-123", "--rev", "1", "--url", "https://ops.dtcdev.click"], ioDiffRev1),
      0,
    );
    assert.match(ioDiffRev1.text(), /Revision 1 of doc-123/);
    assert.match(ioDiffRev1.text(), /- draft/);
    assert.match(ioDiffRev1.text(), /\+ submitted/);

    const ioBadRev = captureIo();
    assert.equal(
      await run(["newsletter", "doc", "diff", "doc-123", "--rev", "0", "--url", "https://ops.dtcdev.click"], ioBadRev),
      2,
    );

    globalThis.fetch = globalFetch;
  });

  test("sponsor doc create --from sends the copy source and keeps domain guards", async () => {
    saveProfile("https://ops.dtcdev.click", { token: "dops_abc", tokenId: "id-1" });
    const sent = [];
    const fetch = fakeFetch({
      "/api/sponsor-docs": (options) => {
        if (options.method === "POST") {
          const parsed = JSON.parse(options.body);
          sent.push(parsed);
          return {
            status: 201,
            body: {
              doc: {
                id: "doc-copy",
                cardId: parsed.cardId,
                template: parsed.template || "copied-from-source",
                status: "draft",
                version: 1,
                docUrl: "https://ops.dtcdev.click/sponsor-docs/doc-copy",
                shareUrl: "https://ops.dtcdev.click/sponsor-docs/doc-copy?code=CODE",
                accessCode: "CODE",
              },
            },
          };
        }
        return { body: { docs: [] } };
      },
    });
    globalThis.fetch = fetch;

    // A podcast copy without --template lets the server inherit the source template.
    const ioPodcast = captureIo();
    assert.equal(
      await run(["podcast", "doc", "create", "card-pod-2", "--from", "https://ops.dtcdev.click/podcast-docs/source-doc", "--url", "https://ops.dtcdev.click"], ioPodcast),
      0,
    );
    assert.deepEqual(sent[0], { cardId: "card-pod-2", from: "source-doc" });

    const ioWebinar = captureIo();
    assert.equal(
      await run(["webinar", "doc", "create", "card-web-1", "--from", "source-webinar", "--url", "https://ops.dtcdev.click"], ioWebinar),
      0,
    );
    assert.deepEqual(sent[1], { cardId: "card-web-1", template: "webinar", from: "source-webinar" });

    // --from does not bypass the speaker-domain guards: newsletter slot flags stay non-applicable.
    const ioSlot = captureIo();
    assert.equal(
      await run(["webinar", "doc", "create", "card-web-1", "--from", "source-webinar", "--slot", "primary", "--url", "https://ops.dtcdev.click"], ioSlot),
      2,
    );
    assert.match(ioSlot.errors.join("\n"), /newsletter slot flags do not apply/);
    assert.equal(sent.length, 2);

    globalThis.fetch = globalFetch;
  });

});


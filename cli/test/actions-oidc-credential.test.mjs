import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { actionsOidcCredential } = await import("../src/commands/auth.mjs");
const { apiFor } = await import("../src/session.mjs");
const { AuthError } = await import("../src/errors.mjs");

const ISSUER = "https://token.actions.githubusercontent.com";
const RUNNER_URL = "https://runner.actions.githubusercontent.com/oidc/token";
const RUNNER_REQUEST_TOKEN = "runner-request-token";

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** An unsigned GitHub Actions OIDC token: only its claims matter to the CLI. */
const oidc = (claims) => `${b64({ alg: "RS256", kid: "key" })}.${b64(claims)}.not-a-real-signature`;
const audienceOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).aud;

const START = Date.parse("2026-12-17T04:00:00Z");
const claims = (exp, aud = "dataops-knowledge-publish") => ({
  iss: ISSUER, aud, exp, iat: exp - 300, nbf: exp - 300,
  repository: "DataTalksClub/dataops-knowledge", ref: "refs/heads/main",
  sha: "a".repeat(40), workflow_ref: "DataTalksClub/dataops-knowledge/.github/workflows/validate.yml@refs/heads/main",
  event_name: "schedule", run_id: "50035846678",
});
const FIRST = oidc(claims(START / 1000 + 300));
const SECOND = oidc(claims(START / 1000 + 900));

let clock;
let env;
const now = () => clock;
const runnerEnv = () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: RUNNER_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN: RUNNER_REQUEST_TOKEN });

/**
 * A GitHub Actions runner token endpoint plus a portal. `reply` is read per
 * request, so a test can change the runner's answer between calls.
 */
function fakeRunnerAndPortal({ reply = () => ({ status: 200, minted: SECOND }), networkError } = {}) {
  const calls = { runner: [], portal: [] };
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.origin === new URL(RUNNER_URL).origin) {
      calls.runner.push({ url: parsed.toString(), authorization: options.headers?.Authorization });
      if (networkError) throw networkError;
      const { status, minted } = reply();
      return new Response(JSON.stringify({ value: minted }), { status });
    }
    calls.portal.push({ route: parsed.pathname, authorization: options.headers?.Authorization });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  return calls;
}

beforeEach(() => {
  clock = START;
  env = {};
});

afterEach(() => {
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
});

describe("GitHub Actions OIDC credential", () => {
  test("stays a static token outside the runner that minted it", async () => {
    assert.equal(actionsOidcCredential("dops_test", { env: runnerEnv(), now }), null);
    assert.equal(actionsOidcCredential(FIRST, { env: {}, now }), null);
    assert.equal(actionsOidcCredential(FIRST, { env: { ACTIONS_ID_TOKEN_REQUEST_URL: RUNNER_URL }, now }), null);
    assert.equal(actionsOidcCredential(FIRST, { env: { ...runnerEnv(), ACTIONS_ID_TOKEN_REQUEST_URL: "http://runner/oidc" }, now }), null);
    assert.equal(actionsOidcCredential(oidc({ iss: "https://oauth.other.example", aud: "x", exp: START / 1000 + 300 }), { env: runnerEnv(), now }), null);
    assert.equal(actionsOidcCredential(oidc({ ...claims(START / 1000 + 300), aud: [] }), { env: runnerEnv(), now }), null);
  });

  test("presents the minted token until a minute before it expires", async () => {
    const calls = fakeRunnerAndPortal();
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 239_000;
    assert.equal(await credential(), FIRST);
    assert.deepEqual(calls.runner, []);
    clock = START + 240_000;
    assert.equal(await credential(), SECOND);
    assert.equal(calls.runner.length, 1);
    assert.equal(calls.runner[0].url, `${RUNNER_URL}?audience=dataops-knowledge-publish`);
    assert.equal(calls.runner[0].authorization, `bearer ${RUNNER_REQUEST_TOKEN}`);
    assert.equal(audienceOf(SECOND), audienceOf(FIRST));
  });

  test("shares one token request between concurrent calls", async () => {
    const calls = fakeRunnerAndPortal();
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 240_000;
    const presented = await Promise.all(Array.from({ length: 12 }, () => credential()));
    assert.deepEqual(presented, Array(12).fill(SECOND));
    assert.equal(calls.runner.length, 1);
  });

  test("keeps a still-valid token when the runner fails, and asks again later", async () => {
    let status = 503;
    const calls = fakeRunnerAndPortal({ reply: () => ({ status, minted: SECOND }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 240_000;
    assert.equal(await credential(), FIRST);
    assert.equal(calls.runner.length, 1);
    status = 200;
    assert.equal(await credential(), SECOND);
    assert.equal(calls.runner.length, 2);
  });

  test("fails with the runner's reason once the token has expired, naming no token", async () => {
    const calls = fakeRunnerAndPortal({ reply: () => ({ status: 401, minted: SECOND }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 300_001;
    await assert.rejects(credential(), (error) => {
      assert.ok(error instanceof AuthError);
      assert.match(error.message, /expired and the runner issued no replacement: .*HTTP 401/);
      for (const secret of [FIRST, SECOND, RUNNER_REQUEST_TOKEN]) assert.ok(!error.message.includes(secret));
      return true;
    });
    assert.deepEqual(calls.portal, []);
  });

  test("refuses a runner response that carries no OIDC token", async () => {
    fakeRunnerAndPortal({ reply: () => ({ status: 200, minted: "not-a-token" }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 300_001;
    await assert.rejects(credential(), /no unexpired OIDC token for dataops-knowledge-publish/);
  });

  test("refuses a successor minted for another audience", async () => {
    const other = oidc(claims(START / 1000 + 900, "another-audience"));
    const calls = fakeRunnerAndPortal({ reply: () => ({ status: 200, minted: other }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 240_000;
    assert.equal(await credential(), FIRST);
    clock = START + 300_001;
    await assert.rejects(credential(), /no unexpired OIDC token for dataops-knowledge-publish/);
    assert.equal(calls.runner.length, 2);
    assert.deepEqual(calls.portal, []);
  });

  test("refuses a successor that is already expired", async () => {
    fakeRunnerAndPortal({ reply: () => ({ status: 200, minted: oidc(claims(START / 1000 + 240)) }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 300_001;
    await assert.rejects(credential(), /no unexpired OIDC token/);
  });

  test("accepts a successor that lists the audience among several", async () => {
    const several = oidc(claims(START / 1000 + 900, ["other-audience", "dataops-knowledge-publish"]));
    fakeRunnerAndPortal({ reply: () => ({ status: 200, minted: several }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 240_000;
    assert.equal(await credential(), several);
  });

  test("reports an unreachable runner endpoint by its cause", async () => {
    fakeRunnerAndPortal({ networkError: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }) });
    const credential = actionsOidcCredential(FIRST, { env: runnerEnv(), now });
    clock = START + 300_001;
    await assert.rejects(credential(), /could not reach the runner's token endpoint: .*ECONNREFUSED/);
  });
});

describe("apiFor with a GitHub Actions OIDC token", () => {
  test("every call after the margin carries a successor token", async (t) => {
    Object.assign(process.env, runnerEnv());
    process.env.DATAOPS_TOKEN = FIRST;
    t.mock.timers.enable({ apis: ["Date"], now: new Date(START) });
    const calls = fakeRunnerAndPortal();
    const api = apiFor({});
    await api.get("/knowledge/manifest");
    t.mock.timers.setTime(START + 241_000);
    await api.get("/knowledge/history", { query: { path: "content/a.md" } });
    await api.get("/knowledge/download", { query: { path: "content/a.md", revision: "r" } });
    assert.deepEqual(calls.portal.map((call) => call.authorization), [`Bearer ${FIRST}`, `Bearer ${SECOND}`, `Bearer ${SECOND}`]);
    assert.equal(calls.runner.length, 1);
  });

  test("a workflow that exports an ordinary token is left alone", async (t) => {
    process.env.DATAOPS_TOKEN = "dops_static";
    const calls = fakeRunnerAndPortal();
    const api = apiFor({});
    await api.get("/knowledge/manifest");
    assert.deepEqual(calls.portal.map((call) => call.authorization), ["Bearer dops_static"]);
    assert.deepEqual(calls.runner, []);
  });

  test("an expired token the runner will not replace ends the call with exit code 3", async (t) => {
    Object.assign(process.env, runnerEnv());
    process.env.DATAOPS_TOKEN = FIRST;
    t.mock.timers.enable({ apis: ["Date"], now: new Date(START + 400_000) });
    fakeRunnerAndPortal({ reply: () => ({ status: 500 }) });
    const io = captureIo();
    const { run } = await import("../src/cli.mjs");
    const code = await run(["kb", "ls", "--json"], io);
    assert.equal(code, 3);
    assert.match(io.errors.join("\n"), /expired and the runner issued no replacement: .*HTTP 500/);
  });
});

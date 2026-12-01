import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, beforeEach, describe, test } from "node:test";

const root = mkdtempSync(path.join(tmpdir(), "dataops-auth-refresh-"));
const configDir = path.join(root, "config");
const configModule = pathToFileURL(fileURLToPath(new URL("../src/config.mjs", import.meta.url))).href;
const authModule = pathToFileURL(fileURLToPath(new URL("../src/commands/auth.mjs", import.meta.url))).href;
const oldConfigDir = process.env.DATAOPS_CONFIG_DIR;
const oldIssuer = process.env.DTC_OAUTH_ISSUER;
const oldToken = process.env.DATAOPS_TOKEN;
let server;
let issuerUrl;
let portalUrl;
let refreshCalls;
let issuerError;
let refreshBarrier;
const namespaceArgs = ["--user", "--map-root-user", "--pid", "--fork"];

process.env.DATAOPS_CONFIG_DIR = configDir;
delete process.env.DATAOPS_TOKEN;

const { resolveProfile, saveProfile } = await import("../src/config.mjs");
const { sessionCredential } = await import("../src/commands/auth.mjs");

function runChild({ separateNamespace = false, onReady = () => {} } = {}) {
  const source = `
    import { readlinkSync } from "node:fs";
    import { resolveProfile } from ${JSON.stringify(configModule)};
    import { whoami } from ${JSON.stringify(authModule)};
    const profile = resolveProfile({ url: ${JSON.stringify(portalUrl)} });
    if (${separateNamespace} && profile.refreshToken !== "initial-refresh-token") {
      throw new Error("Expected the same expired profile");
    }
    const namespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "";
    process.stdout.write("ready " + namespace + "\\n");
    const identity = await whoami({ url: profile.url, json: true });
    if (identity.user?.name !== "Refresh test") throw new Error("Expected the test identity");
    process.stdout.write("ok");
  `;
  return new Promise((resolve, reject) => {
    const nodeArgs = [process.execPath, "--input-type=module", "-e", source];
    const command = separateNamespace ? "unshare" : process.execPath;
    const args = separateNamespace ? [...namespaceArgs, ...nodeArgs] : nodeArgs.slice(1);
    const child = spawn(command, args, {
      env: { ...process.env, DATAOPS_CONFIG_DIR: configDir, DTC_OAUTH_ISSUER: issuerUrl },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 35_000,
    });
    let stdout = "";
    let stderr = "";
    let ready = false;
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (!ready && newline !== -1) {
        ready = true;
        onReady(stdout.slice("ready ".length, newline));
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0
      ? resolve(stdout.slice(stdout.indexOf("\n") + 1))
      : reject(new Error(stderr || `child exit ${code}`)));
  });
}

describe("human session refresh", () => {
  before(async () => {
    server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/me") {
        if (request.headers.authorization !== "Bearer fresh-access-token") {
          response.writeHead(401, { "Content-Type": "application/json" }).end("{}");
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ user: { name: "Refresh test" } }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/oauth/token") {
        response.writeHead(404).end();
        return;
      }
      const attempt = ++refreshCalls;
      let body = "";
      for await (const chunk of request) body += chunk;
      assert.equal(new URLSearchParams(body).get("grant_type"), "refresh_token");
      if (attempt === 1 && refreshBarrier) await refreshBarrier();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const error = issuerError || (attempt > 1 && { error_description: "Refresh token replay detected" });
      response.writeHead(error ? 400 : 200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(error || {
        access_token: "fresh-access-token",
        refresh_token: "rotated-refresh-token",
        expires_in: 3600,
      }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    issuerUrl = `http://127.0.0.1:${server.address().port}`;
    portalUrl = issuerUrl;
    process.env.DTC_OAUTH_ISSUER = issuerUrl;
  });

  beforeEach(() => {
    refreshCalls = 0;
    issuerError = null;
    refreshBarrier = null;
    saveProfile(portalUrl, {
      accessToken: "expired-access-token",
      refreshToken: "initial-refresh-token",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
  });

  test("silently refreshes an expired access token", async () => {
    const credential = sessionCredential(resolveProfile({ url: portalUrl }));
    assert.equal(await credential(), "fresh-access-token");
    assert.equal(refreshCalls, 1);
    const stored = resolveProfile({ url: portalUrl });
    assert.equal(stored.refreshToken, "rotated-refresh-token");
    assert.ok(Date.parse(stored.expiresAt) > Date.now());
  });

  test("serializes concurrent processes and rereads the rotated credentials", async () => {
    const results = await Promise.all([runChild(), runChild()]);
    assert.deepEqual(results, ["ok", "ok"]);
    assert.equal(refreshCalls, 1, "the single-use refresh token is sent only once");
    const stored = resolveProfile({ url: portalUrl });
    assert.equal(stored.accessToken, "fresh-access-token");
    assert.equal(stored.refreshToken, "rotated-refresh-token");
  });

  test("serializes rotation when the contender cannot see the holder's PID", {
    skip: process.platform !== "linux" && "Requires Linux PID namespaces",
  }, async (t) => {
    const probe = spawnSync("unshare", [...namespaceArgs, "true"], { encoding: "utf8" });
    if (probe.status !== 0) {
      const reason = probe.error?.message || probe.stderr.trim();
      if (process.env.DATAOPS_REQUIRE_PID_NAMESPACE_TEST === "1") assert.fail(reason);
      return t.skip(reason);
    }

    let holderNamespace;
    let contenderNamespace;
    let firstRequest;
    const waitingForHolder = new Promise((resolve) => { firstRequest = resolve; });
    let releaseResponse;
    const waitingForContender = new Promise((resolve) => { releaseResponse = resolve; });
    refreshBarrier = () => {
      firstRequest();
      return waitingForContender;
    };

    const holder = runChild({ onReady: (namespace) => { holderNamespace = namespace; } });
    await Promise.race([waitingForHolder, holder]);
    const contender = runChild({
      separateNamespace: true,
      onReady: (namespace) => {
        contenderNamespace = namespace;
        releaseResponse();
      },
    }).finally(releaseResponse);
    const results = await Promise.all([holder, contender]);
    assert.ok(holderNamespace && contenderNamespace);
    assert.notEqual(holderNamespace, contenderNamespace);
    assert.deepEqual(results, ["ok", "ok"]);
    assert.equal(refreshCalls, 1, "the single-use refresh token is sent only once");
    assert.equal(await sessionCredential(resolveProfile({ url: portalUrl }))(), "fresh-access-token");
    assert.equal(refreshCalls, 1, "the saved session remains usable");
  });

  test("surfaces the issuer error description", async () => {
    issuerError = { error: "invalid_grant", error_description: "Refresh token family was revoked." };
    const credential = sessionCredential(resolveProfile({ url: portalUrl }));
    await assert.rejects(() => credential(), /Refresh token family was revoked/);
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (oldConfigDir === undefined) delete process.env.DATAOPS_CONFIG_DIR;
  else process.env.DATAOPS_CONFIG_DIR = oldConfigDir;
  if (oldIssuer === undefined) delete process.env.DTC_OAUTH_ISSUER;
  else process.env.DTC_OAUTH_ISSUER = oldIssuer;
  if (oldToken === undefined) delete process.env.DATAOPS_TOKEN;
  else process.env.DATAOPS_TOKEN = oldToken;
  rmSync(root, { recursive: true, force: true });
});

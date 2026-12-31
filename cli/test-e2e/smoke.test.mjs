// End-to-end smoke: the real CLI binary against the real backend router
// (scripts/test-server.ts: in-process Dynalite, synthetic knowledge in a
// memory-backed S3 store, test auth bypass). Fake data only.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "../../backend");
const bin = path.resolve(here, "../bin/dataops.mjs");

const KNOWLEDGE = {
  "content/newsletter/sops/schedule-newsletter.md": [
    "---",
    "id: newsletter.schedule",
    "title: Schedule the weekly newsletter",
    "summary: How to schedule a synthetic weekly newsletter issue",
    "doc_type: sop",
    "---",
    "",
    "# Schedule the weekly newsletter",
    "",
    "Open the synthetic mail tool and schedule the issue for Monday.",
  ].join("\n"),
  "content/finance/reference/invoices.md": [
    "---",
    "id: finance.invoices",
    "title: Invoice reference",
    "summary: Synthetic notes about sponsor invoices",
    "doc_type: reference",
    "---",
    "",
    "A sponsor invoice is sent after the newsletter placement is published.",
  ].join("\n"),
};

let server;
let baseUrl;
let workDir;

function startServer(knowledgeRoot) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/test-server.ts"], {
      cwd: backendDir,
      detached: true,
      env: {
        ...process.env,
        NODE_ENV: "test",
        SKIP_AUTH: "true",
        PORT: "0",
        DATAOPS_DOCS_DOMAIN: "true",
        DTC_OFFLINE: "1",
        DTC_CACHE_ROOT: knowledgeRoot,
        FRONTEND_ROOT: "../frontend",
        E2E_TEMPLATE_ACTOR_ID: "00000000-0000-0000-0000-000000000001",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    const timer = setTimeout(() => reject(new Error(`test server did not start:\n${log}`)), 90_000);
    const onData = (chunk) => {
      log += chunk;
      const match = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(log);
      if (match) {
        clearTimeout(timer);
        resolve({ child, url: match[1] });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`test server exited with ${code}:\n${log}`));
    });
  });
}

/** Run the CLI binary; returns { code, stdout, stderr, json }. */
function cli(...args) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    env: {
      ...process.env,
      DATAOPS_URL: baseUrl,
      DATAOPS_TOKEN: "e2e-test-bypass",
      DATAOPS_CONFIG_DIR: path.join(workDir, "config"),
    },
    encoding: "utf8",
  });
  let json;
  if (args.includes("--json") && result.status === 0) json = JSON.parse(result.stdout);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), "dataops-cli-e2e-"));
  const knowledgeRoot = path.join(workDir, "knowledge");
  for (const [file, text] of Object.entries(KNOWLEDGE)) {
    mkdirSync(path.dirname(path.join(knowledgeRoot, file)), { recursive: true });
    writeFileSync(path.join(knowledgeRoot, file), text);
  }
  ({ child: server, url: baseUrl } = await startServer(knowledgeRoot));
});

after(() => {
  if (server) {
    server.removeAllListeners("exit");
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("dataops CLI against a local backend", () => {
  let cardId;
  let taskId;

  test("whoami identifies the actor", () => {
    const result = cli("whoami", "--json");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.user.email, "grace@datatalks.club");
  });

  test("sponsor create accepts web form fields and reads back the linked records", () => {
    function createAndShow(kind, fields) {
      const created = cli("sponsors", "create", kind, "--data", JSON.stringify(fields), "--json");
      assert.equal(created.code, 0, created.stderr);
      assert.ok(created.json.id);
      const shown = cli("sponsors", "show", kind, created.json.id, "--json");
      assert.equal(shown.code, 0, shown.stderr);
      assert.equal(shown.json.id, created.json.id);
      for (const [key, value] of Object.entries(fields)) assert.deepEqual(shown.json[key], value, key);
      return shown.json;
    }

    const organization = createAndShow("organizations", {
      displayName: "Synthetic Sponsor", domain: "sponsor.example.test", notes: "Local test",
    });
    assert.equal(organization.active, true);
    const contact = createAndShow("contacts", {
      organizationId: organization.id, name: "Synthetic Contact",
      emails: ["contact@sponsor.example.test"], primary: true,
    });
    const deal = createAndShow("deals", {
      organizationId: organization.id, primaryContactId: contact.id, status: "agreed", amountEur: 1200,
    });
    assert.equal(deal.productKind, "one-off");
    const defaultDeal = createAndShow("deals", { organizationId: organization.id });
    assert.equal(defaultDeal.status, "open");
  });

  test("a Card created from a Template carries its Tasks", () => {
    const templates = cli("templates", "list", "--json");
    assert.equal(templates.code, 0, templates.stderr);
    const type = templates.json.templates[0].type;
    const created = cli("cards", "create", "--title", "Synthetic newsletter", "--date", "2026-11-02", "--template", type, "--json");
    assert.equal(created.code, 0, created.stderr);
    cardId = created.json.card.id;
    taskId = created.json.tasks[0].id;
    const shown = cli("cards", "show", cardId, "--json");
    assert.deepEqual(shown.json.tasks.map((task) => task.id), [taskId]);
  });

  test("the card's tasks are listed, and done enforces then accepts the proof", () => {
    const listed = cli("tasks", "list", "--card", cardId, "--json");
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(listed.json.tasks.map((task) => task.id), [taskId]);

    const refused = cli("tasks", "done", taskId, "--json");
    assert.equal(refused.code, 6);
    assert.match(JSON.parse(refused.stderr).error.message, /required link/);

    const done = cli("tasks", "done", taskId, "--link", "https://example.test/synthetic-output", "--json");
    assert.equal(done.code, 0, done.stderr);
    assert.equal(done.json.status, "done");
    assert.equal(done.json.link, "https://example.test/synthetic-output");

    const reopened = cli("tasks", "reopen", taskId, "--json");
    assert.equal(reopened.json.status, "todo");
  });

  test("waiting and unblocking go through the follow-up actions", () => {
    const waiting = cli("tasks", "wait", taskId, "--for", "Synthetic sponsor", "--follow-up", "2026-10-30", "--channel", "email", "--note", "Asked for a logo", "--json");
    assert.equal(waiting.code, 0, waiting.stderr);
    assert.equal(waiting.json.status, "waiting");
    const beforeDue = cli("tasks", "list", "--queue", "--as-of", "2026-10-29", "--json");
    assert.equal(beforeDue.code, 0, beforeDue.stderr);
    assert.ok(!beforeDue.json.tasks.some((task) => task.id === taskId));
    const dueToday = cli("tasks", "list", "--queue", "--as-of", "2026-10-30", "--json");
    assert.equal(dueToday.code, 0, dueToday.stderr);
    assert.ok(dueToday.json.tasks.some((task) => task.id === taskId));
    const queue = cli("tasks", "list", "--waiting", "--as-of", "2026-10-29", "--json");
    assert.ok(queue.json.tasks.some((task) => task.id === taskId));
    const unblocked = cli("tasks", "unblock", taskId, "--note", "Logo received", "--json");
    assert.equal(unblocked.json.status, "todo");
  });

  test("skip resolves a Task without proof and unskip reopens it", () => {
    assert.equal(cli("tasks", "skip", taskId).code, 2);
    const skipped = cli("tasks", "skip", taskId, "--reason", "Synthetic: not applicable", "--json");
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.equal(skipped.json.status, "skipped");
    assert.equal(skipped.json.skipReason, "Synthetic: not applicable");
    const card = cli("cards", "show", cardId, "--json");
    assert.equal(card.json.card.openTaskCount, 0);
    const unskipped = cli("tasks", "unskip", taskId, "--json");
    assert.equal(unskipped.code, 0, unskipped.stderr);
    assert.equal(unskipped.json.status, "todo");
  });

  test("knowledge base: tree, search with snippets, show, and related", () => {
    const tree = cli("kb", "tree", "--json");
    assert.equal(tree.code, 0, tree.stderr);
    assert.deepEqual(tree.json.folders.map((folder) => folder.name), ["finance", "newsletter"]);

    const search = cli("kb", "search", "sponsor invoice", "--json");
    assert.equal(search.code, 0, search.stderr);
    assert.ok(
      search.json.results.length > 0,
      `expected a sponsor invoice search result; received ${JSON.stringify(search.json)}`,
    );
    assert.equal(search.json.results[0].id, "finance.invoices");
    assert.match(search.json.results[0].snippet, /sponsor invoice/);
    assert.equal(typeof search.json.results[0].score, "number");

    const filtered = cli("kb", "search", "newsletter", "--type", "sop", "--json");
    assert.deepEqual(filtered.json.results.map((item) => item.id), ["newsletter.schedule"]);

    const shown = cli("kb", "show", "newsletter.schedule");
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /# Schedule the weekly newsletter/);

    const related = cli("kb", "related", taskId, "--json");
    assert.equal(related.code, 0, related.stderr);
    assert.equal(related.json.subject.kind, "task");
    assert.ok(Array.isArray(related.json.matches));

    assert.equal(cli("kb", "show", "no.such.doc").code, 4);
  });

  test("a newsletter issue gets its Card on request and owns it", async () => {
    // The server creates weekly issue Cards from the Template of type "newsletter".
    const fixture = await fetch(`${baseUrl}/__e2e__/template-fixtures`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Synthetic newsletter issue",
        type: "newsletter",
        triggerType: "manual",
        references: [],
        taskDefinitions: [
          { refId: "draft", description: "Draft the synthetic issue", offsetDays: -3 },
          { refId: "primary-copy", description: "Collect primary sponsor copy", offsetDays: -5, optionalGroup: "primary-slot" },
        ],
      }),
    });
    assert.equal(fixture.status, 201);
    // Far ahead, the issue is planned without a Card until it is due.
    const issue = cli("newsletter", "create", "--date", "2031-11-10", "--number", "401", "--json");
    assert.equal(issue.code, 0, issue.stderr);
    assert.equal(issue.json.cardId, undefined);
    assert.ok(issue.json.cardDueDate);
    const created = cli("newsletter", "create-card", issue.json.id, "--json");
    assert.equal(created.code, 0, created.stderr);
    const cardId = created.json.cardId;
    assert.ok(cardId);
    const lookup = cli("newsletter", "list", "--card", cardId, "--json");
    assert.deepEqual(lookup.json.items.map((item) => item.id), [issue.json.id]);

    // The Card cannot be deleted on its own; deleting the issue deletes it.
    assert.notEqual(cli("cards", "delete", cardId, "--yes").code, 0);
    const deleted = cli("newsletter", "delete", issue.json.id, "--confirm", "--json");
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(cli("cards", "show", cardId).code, 4);
    assert.equal(cli("newsletter", "show", issue.json.id).code, 4);
  });

  test("bookkeeping set --amount-eur --rate-source recomputes foreign-currency EUR components and preserves unrelated fields", async () => {
    const createRes = await fetch(`${baseUrl}/api/bookkeeping/transactions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        transactionDate: "2026-11-05",
        paidDate: "2026-11-06",
        counterparty: "Synthetic Cloud E2E",
        description: "Synthetic subscription",
        amount: "100.00",
        currency: "USD",
        vatAmount: "20.00",
        vatCurrency: "USD",
        entryType: "expense",
        category: "Infrastructure",
        comment: "Preserve E2E comment",
        sourceType: "manual",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();

    const preview = cli(
      "bookkeeping", "set", created.id,
      "--amount-eur", "90.00",
      "--rate-source", "Synthetic Revolut 2026-11-06",
      "--json",
    );
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(preview.json.mode, "dry-run");

    const applied = cli(
      "bookkeeping", "set", created.id,
      "--amount-eur", "90.00",
      "--rate-source", "Synthetic Revolut 2026-11-06",
      "--apply",
      "--json",
    );
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(applied.json.mode, "apply");

    const shown = cli("bookkeeping", "show", created.id, "--json");
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.json.amountEur, "90.00");
    assert.equal(shown.json.rateSource, "Synthetic Revolut 2026-11-06");
    assert.equal(shown.json.grossAmountEur, "90.00");
    assert.equal(shown.json.vatAmountEur, "18.00");
    assert.equal(shown.json.category, "Infrastructure");
    assert.equal(shown.json.comment, "Preserve E2E comment");
  });

  test("a plan step can be left undated until it is scheduled", () => {
    const planId = "synthetic-undated-plan";
    const plan = cli("plans", "create", "--id", planId, "--title", "Synthetic plan", "--owner", cli("whoami", "--json").json.user.id, "--json");
    assert.equal(plan.code, 0, plan.stderr);

    const step = (description, ...args) => cli("tasks", "create", "--description", description, ...args, "--json");
    const created = step("Synthetic unscheduled step", "--subject-type", "plan", "--subject-id", planId, "--date", "none");
    assert.equal(created.code, 0, created.stderr);
    assert.equal(created.json.date, "undated");
    const taskId = created.json.id;

    const onPlan = cli("tasks", "list", "--subject-type", "plan", "--subject-id", planId, "--json");
    assert.deepEqual(onPlan.json.tasks.map((task) => task.id), [taskId]);
    const work = cli("api", "GET", `/api/plans/${planId}/work`, "--json");
    assert.deepEqual(work.json.tasks.map((task) => [task.id, task.date]), [[taskId, "undated"]]);

    const has = (result) => result.json.tasks.some((task) => task.id === taskId);
    const today = onPlan.json.today;
    assert.ok(!has(cli("tasks", "list", "--mine", "--queue", "--json")));
    assert.ok(!has(cli("tasks", "list", "--overdue", "--json")));
    assert.ok(!has(cli("tasks", "ready", "--all", "--json")));

    // Scheduling the step puts it in today's queue; clearing the date takes it back out.
    const scheduled = cli("tasks", "update", taskId, "--date", today, "--json");
    assert.equal(scheduled.code, 0, scheduled.stderr);
    assert.equal(scheduled.json.date, today);
    assert.ok(has(cli("tasks", "list", "--mine", "--queue", "--json")));
    assert.ok(has(cli("tasks", "ready", "--all", "--json")));
    const cleared = cli("tasks", "update", taskId, "--date", "none", "--json");
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.equal(cleared.json.date, "undated");
    assert.ok(!has(cli("tasks", "list", "--mine", "--queue", "--json")));
    assert.ok(!has(cli("tasks", "ready", "--all", "--json")));

    // Every other Task keeps its date: the default is still today, and the API refuses the rest.
    assert.equal(step("Synthetic dated step").json.date, today);
    const refused = step("Synthetic bare step", "--date", "none");
    assert.equal(refused.code, 6);
    assert.match(JSON.parse(refused.stderr).error.message, /Only a Task about a plan can be undated/);
  });

  test("unknown records and bad input use their exit codes", () => {
    assert.equal(cli("tasks", "show", "00000000-0000-0000-0000-00000000dead").code, 4);
    assert.equal(cli("cards", "stage", cardId, "nowhere").code, 2);
  });
});

import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");
const { docRefFromUrl } = await import("../src/commands/kb.mjs");

afterEach(() => {
  globalThis.fetch = realFetch;
});

const DOCS = [
  { id: "news.schedule", path: "content/newsletter/sops/schedule.md", title: "Schedule the newsletter", doc_type: "sop" },
  { id: "news.ref", path: "content/newsletter/reference.md", title: "Newsletter reference", doc_type: "reference" },
  { id: "fin.invoice", path: "content/finance/reference/invoice.md", title: "Invoices", doc_type: "reference" },
];

const byRef = (ref) => DOCS.find((doc) => doc.id === ref || doc.path === ref || doc.path === `content/${ref}`);
const docsRoutes = {
  "GET /docs": ({ query }) =>
    query.path ? { path: query.path, content: `# ${byRef(query.path).title}\n`, revision: "rev-1" } : { documents: DOCS },
  "GET /docs/resolve": ({ query }) => (byRef(query.ref) ? { document: byRef(query.ref) } : { status: 404, body: { error: `Document reference not found: ${query.ref}` } }),
};

describe("kb search", () => {
  test("queries the docs index directly, not through the /work seam, and keeps rank order", async () => {
    const calls = fakePortal({
      "GET /search": {
        query: "invoice",
        results: [
          { id: "fin.invoice", path: DOCS[2].path, title: "Invoices", doc_type: "reference", score: 3.2, snippet: "…send the invoice…" },
          { id: "news.ref", path: DOCS[1].path, title: "Newsletter reference", doc_type: "reference", score: 1.1, summary: "Plan" },
        ],
      },
    });
    const io = captureIo();
    assert.equal(await run(["kb", "search", "sponsor", "invoice", "--type", "reference", "--limit", "5", "--json"], io), 0);
    assert.equal(calls[0].rawPath, "/search");
    assert.deepEqual(calls[0].query, { q: "sponsor invoice", source: "docs", limit: "5", doc_type: "reference" });
    const result = io.json();
    assert.deepEqual(result.results.map((item) => [item.rank, item.id]), [[1, "fin.invoice"], [2, "news.ref"]]);
    assert.equal(result.results[1].snippet, "Plan");
  });

  test("an empty query is a usage error", async () => {
    assert.equal(await run(["kb", "search"], captureIo()), 2);
  });

  test("no matches points at the secrets store for credentials", async () => {
    fakePortal({ "GET /search": { query: "elevenlabs", results: [] } });
    const io = captureIo();
    assert.equal(await run(["kb", "search", "elevenlabs"], io), 0);
    assert.match(io.text(), /No documents match "elevenlabs"/);
    assert.match(io.text(), /dataops secrets list elevenlabs/);
  });
});

describe("kb recent", () => {
  test("lists recently changed docs with the limit and a readable table", async () => {
    const calls = fakePortal({
      "GET /knowledge/recent": {
        revision: "rev-2",
        complete: false,
        scanned: 3,
        changes: [
          { path: "content/newsletter/sops/schedule.md", operation: "edit", actor: "git:DataTalksClub/dataops-knowledge@0123456789ab", actorName: "Git 0123456", time: "2026-10-15T10:00:00.000Z", changes: 2, deleted: false },
          { path: "content/old.md", operation: "delete", actor: "u1", actorName: "Orin Vale", time: "2026-10-14T09:00:00.000Z", changes: 1, deleted: true },
        ],
      },
    });
    const io = captureIo();
    assert.equal(await run(["kb", "recent", "--limit", "2"], io), 0);
    assert.equal(calls[0].rawPath, "/knowledge/recent");
    assert.deepEqual(calls[0].query, { limit: "2" });
    assert.match(io.text(), /Git 0123456\s+edit x2\s+newsletter\/sops\/schedule\.md/);
    assert.match(io.text(), /Orin Vale\s+delete\s+old\.md \(deleted\)/);
    assert.equal(await run(["kb", "recent", "--limit", "0"], captureIo()), 2);
  });
});

describe("kb browse", () => {
  test("show resolves an id and prints the markdown", async () => {
    fakePortal(docsRoutes);
    const io = captureIo();
    assert.equal(await run(["kb", "show", "news.schedule"], io), 0);
    assert.equal(io.text(), "# Schedule the newsletter\n");
  });

  test("show leads with the operator note and keeps the original Markdown in JSON", async () => {
    const content = "# Synthetic template\n\nTemplate body.";
    fakePortal({
      "GET /docs/resolve": { document: { path: "content/template.md", operator_notes: "Confirm all channels before sending." } },
      "GET /docs": { content, path: "content/template.md" },
    });
    const io = captureIo();
    assert.equal(await run(["kb", "show", "template.synthetic"], io), 0);
    assert.equal(io.text(), `Operator note — Confirm all channels before sending.\n\n${content}`);
    const json = captureIo();
    assert.equal(await run(["kb", "show", "template.synthetic", "--json"], json), 0);
    assert.equal(json.json().content, content);
    assert.equal(json.json().document.operator_notes, "Confirm all channels before sending.");
  });

  test("an unknown reference exits 4", async () => {
    fakePortal(docsRoutes);
    assert.equal(await run(["kb", "show", "missing.doc"], captureIo()), 4);
  });

  test("ls lists one folder; tree nests folders and respects --depth", async () => {
    fakePortal(docsRoutes);
    let io = captureIo();
    await run(["kb", "ls", "content/newsletter", "--json"], io);
    const listing = io.json();
    assert.deepEqual(listing.folders, [{ name: "sops", path: "newsletter/sops", documents: 1 }]);
    assert.deepEqual(listing.documents.map((doc) => doc.id), ["news.ref"]);
    io = captureIo();
    await run(["kb", "tree", "--depth", "1", "--json"], io);
    const tree = io.json();
    assert.deepEqual(tree.folders.map((folder) => folder.name), ["finance", "newsletter"]);
    assert.ok(tree.folders[1].folders[0].collapsed);
    io = captureIo();
    await run(["kb", "tree"], io);
    assert.match(io.text(), /^content\/\n {2}finance\/\n {4}reference\/\n {6}- Invoices \[reference\] fin\.invoice/);
  });
});

describe("kb related", () => {
  test("lists the docs a task links, then search matches that are not already linked", async () => {
    const calls = fakePortal({
      ...docsRoutes,
      "GET /api/tasks/t-1": {
        id: "t-1",
        description: "Schedule the 2026-11-02 issue",
        cardId: "c-1",
        templateId: "tpl-1",
        instructionDocId: "news.schedule",
        instructionsUrl: "https://portal.test/knowledge?path=content/newsletter/reference.md",
      },
      "GET /api/cards/c-1": { card: { id: "c-1", title: "Newsletter", sourceDocIds: ["gone.doc"] } },
      "GET /api/templates/tpl-1": { template: { id: "tpl-1", name: "Newsletter issue", sourceDocIds: ["news.schedule"] } },
      "GET /search": {
        results: [
          { id: "news.schedule", path: DOCS[0].path, title: "Schedule the newsletter", doc_type: "sop", score: 5 },
          { id: "fin.invoice", path: DOCS[2].path, title: "Invoices", doc_type: "reference", score: 1, snippet: "x" },
        ],
      },
    });
    const io = captureIo();
    assert.equal(await run(["kb", "related", "t-1", "--json"], io), 0);
    const result = io.json();
    assert.deepEqual(result.subject, { kind: "task", id: "t-1", title: "Schedule the 2026-11-02 issue", cardId: "c-1", templateId: "tpl-1" });
    assert.deepEqual(result.linked.map((doc) => [doc.id, doc.via]), [
      ["news.schedule", "task instructions"],
      ["news.ref", "task instructions link"],
    ]);
    assert.deepEqual(result.unresolved.map((item) => item.ref), ["gone.doc"]);
    assert.equal(result.query, "Schedule the issue Newsletter Newsletter issue");
    assert.deepEqual(result.matches.map((item) => item.id), ["fin.invoice"]);
    assert.equal(calls.find((call) => call.route === "/search").query.source, "docs");
  });

  test("falls back to a card id and reports a missing id as not found", async () => {
    fakePortal({
      ...docsRoutes,
      "GET /api/cards/c-9": { card: { id: "c-9", title: "Invoice run" } },
      "GET /search": { results: [] },
    });
    let io = captureIo();
    assert.equal(await run(["kb", "related", "c-9", "--json"], io), 0);
    assert.equal(io.json().subject.kind, "card");
    io = captureIo();
    assert.equal(await run(["kb", "related", "nothing"], io), 4);
    assert.match(io.errors.join("\n"), /No Task or Card with id nothing/);
  });

  test("doc references are read out of portal and content links", () => {
    assert.equal(docRefFromUrl("https://ops.example/knowledge?path=content/a/b.md"), "content/a/b.md");
    assert.equal(docRefFromUrl("/docs?docId=a.b"), "a.b");
    assert.equal(docRefFromUrl("https://github.com/org/repo/blob/main/content/a/b.md"), "content/a/b.md");
    assert.equal(docRefFromUrl("https://example.com/unrelated"), "");
    assert.equal(docRefFromUrl(""), "");
  });
});

describe("kb write", () => {
  test("resolves the sponsored-block SOP ID and preserves source metadata from kb show", async () => {
    const id = "sop.newsletter.sponsorship.fill-in-the-sponsored-block-in-the-newsletter";
    const document = { id, path: "content/newsletter/sops/complete-sponsored-block.md", doc_type: "sop" };
    const content = [
      "---",
      `id: ${id}`,
      "doc_type: sop",
      "source: Processes/Newsletter archive/Sponsored block.docx",
      "---",
      "# Example newsletter SOP",
      "",
    ].join("\n");
    const calls = fakePortal({
      "GET /docs/resolve": ({ query }) => {
        assert.deepEqual(query, { ref: id });
        return { document };
      },
      "GET /docs": ({ query }) => {
        if (query.path !== document.path) {
          return { status: 400, body: { error: "Document path may only contain letters, numbers, slash, dash, underscore, and .md" } };
        }
        return { path: document.path, content, revision: "rev-1" };
      },
      "PUT /docs": ({ body }) => body.republish && body.content !== content
        ? { status: 409, body: { error: "Republishing requires content identical to the current document" } }
        : { path: document.path, revision: "rev-2" },
      "POST /docs/preview-write": { dryRun: true, revision: "rev-1" },
    });
    const dir = mkdtempSync(path.join(tmpdir(), "kb-write-id-"));
    try {
      const file = path.join(dir, "show dump.md");
      const shown = captureIo();
      assert.equal(await run(["kb", "show", id, "--json"], shown), 0);
      writeFileSync(file, shown.json().content);

      const write = ["kb", "write", id, "--file", file];
      assert.equal(await run(write, captureIo()), 0);
      assert.deepEqual(calls.at(-1).query, { path: document.path });
      assert.deepEqual(calls.at(-1).body, { content, expectedRevision: "rev-1" });

      assert.equal(await run([...write, "--dry-run"], captureIo()), 0);
      assert.equal(calls.at(-1).body.path, document.path);
      assert.equal(calls.at(-1).body.content, content);

      assert.equal(await run([...write, "--republish"], captureIo()), 0);
      assert.deepEqual(calls.at(-1).body, { content, expectedRevision: "rev-1", republish: true });

      writeFileSync(file, content + "\nUnexpected change.\n");
      assert.equal(await run([...write, "--republish"], captureIo()), 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("publishes against the document's current revision", async () => {
    const calls = fakePortal({
      ...docsRoutes,
      "PUT /docs": ({ query, body }) => ({ path: query.path, revision: "rev-2", warnings: [], received: body }),
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    assert.equal(await run(["kb", "write", "newsletter/reference.md", "--file", file], captureIo()), 0);
    const put = calls.at(-1);
    assert.equal(put.query.path, "content/newsletter/reference.md");
    assert.equal(put.body.expectedRevision, "rev-1");
  });

  test("a new document needs --create, which creates it at the head revision first", async () => {
    const calls = fakePortal({
      "GET /docs": { status: 404, body: { error: "Document not found" } },
      "GET /knowledge/publication": { revision: "rev-head" },
      "POST /docs": ({ body }) => ({ status: 201, body: { path: body.path, revision: "rev-new" } }),
      "PUT /docs": ({ query }) => ({ path: query.path, revision: "rev-3" }),
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    assert.equal(await run(["kb", "write", "new/doc.md", "--file", file], captureIo()), 2);
    assert.equal(await run(["kb", "write", "new/doc.md", "--file", file, "--create", "--title", "New"], captureIo()), 0);
    const post = calls.find((call) => call.method === "POST");
    assert.deepEqual(post.body, { path: "content/new/doc.md", absent: true, expectedRevision: "rev-head", title: "New", content: readFileSync(file, "utf8") });
    assert.equal(calls.at(-1).body.expectedRevision, "rev-new");
  });

  test("waits out a pending validation and publishes when the receipt lands", async () => {
    let puts = 0;
    fakePortal({
      ...docsRoutes,
      "PUT /docs": ({ query }) => {
        puts += 1;
        if (puts < 3) return { status: 422, body: { error: "Knowledge edit abc123 is pending the full authored-content gates.", validation: { id: "abc123", status: "pending", url: "https://example.com/runs/1" } } };
        return { path: query.path, revision: "rev-2", warnings: [] };
      },
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    const io = captureIo();
    assert.equal(await run(["kb", "write", "newsletter/reference.md", "--file", file, "--wait", "5"], io), 0);
    assert.equal(puts, 3);
    assert.match(io.text(), /Edit abc123 is pending the authored-content gates/);
    assert.match(io.text(), /Published content\/newsletter\/reference\.md \(revision rev-2\)\./);
  });

  test("a create waits out a pending validation too", async () => {
    let posts = 0;
    fakePortal({
      "GET /docs": { status: 404, body: { error: "Document not found" } },
      "GET /knowledge/publication": { revision: "rev-head" },
      "POST /docs": ({ body }) => {
        posts += 1;
        if (posts === 1) return { status: 422, body: { error: "Knowledge edit def456 is pending the full authored-content gates.", validation: { id: "def456", status: "pending", url: null } } };
        return { status: 201, body: { path: body.path, revision: "rev-new" } };
      },
      "PUT /docs": ({ query }) => ({ path: query.path, revision: "rev-3" }),
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    assert.equal(await run(["kb", "write", "new/doc.md", "--file", file, "--create", "--wait", "5"], captureIo()), 0);
    assert.equal(posts, 2);
  });

  test("a failed validation is reported at once, without waiting", async () => {
    let puts = 0;
    fakePortal({
      ...docsRoutes,
      "PUT /docs": () => {
        puts += 1;
        return { status: 400, body: { error: "Knowledge edit abc123 was rejected by the authored-content gates.", validation: { id: "abc123", status: "failed", url: "https://example.com/runs/1" } } };
      },
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    assert.equal(await run(["kb", "write", "newsletter/reference.md", "--file", file, "--wait", "5"], captureIo()), 6);
    assert.equal(puts, 1);
  });

  test("gives up after the wait budget and reports the pending answer", async () => {
    let puts = 0;
    fakePortal({
      ...docsRoutes,
      "PUT /docs": () => {
        puts += 1;
        return { status: 422, body: { error: "Knowledge edit abc123 is pending the full authored-content gates.", validation: { id: "abc123", status: "pending", url: null } } };
      },
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    assert.equal(await run(["kb", "write", "newsletter/reference.md", "--file", file, "--wait", "1"], captureIo()), 6);
    assert.ok(puts >= 2, `expected retries within the budget, got ${puts}`);
  });

  test("refuses to overwrite a document someone else edited during the wait", async () => {
    let gets = 0;
    let puts = 0;
    fakePortal({
      "GET /docs": ({ query }) => {
        gets += 1;
        return { path: query.path, content: gets === 1 ? "# Original\n" : "# Someone else\n", revision: `rev-${gets}` };
      },
      "PUT /docs": () => {
        puts += 1;
        return { status: 422, body: { error: "Knowledge edit abc123 is pending the full authored-content gates.", validation: { id: "abc123", status: "pending", url: null } } };
      },
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    assert.equal(await run(["kb", "write", "newsletter/reference.md", "--file", file, "--wait", "5"], captureIo()), 5);
    assert.equal(puts, 1);
  });

  test("dry run previews a write and publishes nothing", async () => {
    const calls = fakePortal({
      "POST /docs/preview-write": ({ body }) => ({
        dryRun: true,
        revision: "rev-1",
        changes: [body.path, "content/indexes/document-index.md"],
        regenerated: ["content/indexes/document-index.md"],
      }),
    });
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    const io = captureIo();
    assert.equal(await run(["kb", "write", "newsletter/reference.md", "--file", file, "--dry-run", "--json"], io), 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].rawPath, "/docs/preview-write");
    assert.equal(calls[0].body.path, "content/newsletter/reference.md");
    assert.equal(calls[0].body.create, false);
    assert.deepEqual(io.json().regenerated, ["content/indexes/document-index.md"]);
  });

  test("regenerate accepts --all or one generated ID", async () => {
    const calls = fakePortal({
      "POST /docs/regenerate": ({ body }) => ({ revision: "rev-2", regenerated: body.all ? ["content/index.md"] : [body.id] }),
    });
    assert.equal(await run(["kb", "regenerate", "--all", "--json"], captureIo()), 0);
    assert.deepEqual(calls[0].body, { all: true });
    assert.equal(await run(["kb", "regenerate", "reference.indexes.document-index", "--json"], captureIo()), 0);
    assert.deepEqual(calls[1].body, { id: "reference.indexes.document-index" });
    assert.equal(await run(["kb", "regenerate"], captureIo()), 2);
  });

  test("deprecate and archive change document lifecycle through the shared write route", async () => {
    const calls = fakePortal({
      "POST /docs/status": ({ body }) => ({ id: body.ref, status: body.status, revision: "rev-3", path: "content/legacy.md" }),
    });
    assert.equal(await run(["kb", "deprecate", "sop.old", "--replaced-by", "sop.new"], captureIo()), 0);
    assert.deepEqual(calls[0].body, { ref: "sop.old", status: "deprecated", replaced_by: "sop.new" });
    assert.equal(await run(["kb", "archive", "sop.old"], captureIo()), 0);
    assert.deepEqual(calls[1].body, { ref: "sop.old", status: "archived" });
  });
});

describe('kb template validation before mutation', () => {
  test('rejects invalid new template before create', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kb-placeholder-'));
    try {
      const file = path.join(dir, 'body.md'); writeFileSync(file, '## Template\n```\nHello <NAME>\n```');
      const calls = fakePortal({});
      const io = captureIo();
      assert.equal(await run(['kb','write','example/templates/mail.md','--file',file,'--create'],io),2);
      assert.equal(calls.length,0);
      assert.match(io.errors.join("\n"), /Missing explanation/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
});

describe("kb create --from and kb export", () => {
  test("copy posts the source reference at the head revision", async () => {
    const calls = fakePortal({
      "GET /knowledge/publication": { revision: "rev-head" },
      "POST /docs": ({ body }) => ({ status: 201, body: { path: body.path, revision: "rev-copy" } }),
    });
    const io = captureIo();
    assert.equal(await run(["kb", "create", "content/newsletter/copied.md", "--from", "news.ref", "--title", "Copied reference"], io), 0);
    const post = calls.find((call) => call.method === "POST");
    assert.deepEqual(post.body, { path: "content/newsletter/copied.md", from: "news.ref", title: "Copied reference", absent: true, expectedRevision: "rev-head" });
    assert.match(io.text(), /Created content\/newsletter\/copied\.md \(revision rev-copy\)\./);
  });

  test("copy without --from is a usage error and calls nothing", async () => {
    const calls = fakePortal({});
    const io = captureIo();
    assert.equal(await run(["kb", "create", "content/newsletter/copied.md"], io), 2);
    assert.match(io.errors.join("\n"), /--from <doc-id> is required/);
    assert.equal(calls.length, 0);
  });

  test("export prints markdown by default and rejects unsupported formats", async () => {
    const calls = fakePortal({ "GET /docs/export": () => new Response("# Copied reference\n") });
    const io = captureIo();
    assert.equal(await run(["kb", "export", "news.ref"], io), 0);
    assert.equal(calls[0].query.ref, "news.ref");
    assert.equal(calls[0].query.format, "md");
    assert.equal(io.text(), "# Copied reference\n");
    const bad = captureIo();
    assert.equal(await run(["kb", "export", "news.ref", "--format", "pdf"], bad), 2);
    assert.match(bad.errors.join("\n"), /--format must be md, docx, or txt/);
  });

  test("docx export writes the binary bytes to --output", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kb-export-"));
    try {
      const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 128, 42]);
      const calls = fakePortal({ "GET /docs/export": () => new Response(bytes) });
      const output = path.join(dir, "doc.docx");
      const io = captureIo();
      assert.equal(await run(["kb", "export", "news.ref", "--format", "docx", "--output", output], io), 0);
      assert.equal(calls[0].query.format, "docx");
      assert.deepEqual(readFileSync(output), bytes);
      assert.match(io.text(), /Saved .*doc\.docx \(8 bytes\)\./);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

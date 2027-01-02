import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yauzl from "yauzl";
import { upload, confirm, report, alias, aliases, balances, matches, attachDoc, voidLedger, restoreLedger, correctEur, note, commands } from "../src/commands/reconcile.mjs";
import { exitCodeFor, EXIT } from "../src/errors.mjs";

const withFakePortal = async (routes, run) => {
  const originalFetch = globalThis.fetch, oldToken = process.env.DATAOPS_TOKEN;
  process.env.DATAOPS_TOKEN = "sanitized-test-token";
  let calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET", body: options.body, headers: options.headers || {} });
    for (const [match, respond] of [...routes].sort((left, right) => String(right[0]).length - String(left[0]).length)) {
      if (typeof match === "string" ? url.includes(match) : match(url)) {
        const body = typeof respond === "function" ? respond({ url: String(url), options }) : respond;
        if (body instanceof Response) return body;
        return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}));
      }
    }
    return new Response(JSON.stringify({ error: `no fake for ${url}` }), { status: 404 });
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.DATAOPS_TOKEN; else process.env.DATAOPS_TOKEN = oldToken;
  }
};

const archiveEntries = (path) => new Promise((resolve, reject) => {
  yauzl.open(path, { lazyEntries: true }, (error, zip) => {
    if (error) return reject(error);
    const entries = [];
    zip.on("error", reject);
    zip.on("entry", (entry) => {
      zip.openReadStream(entry, (streamError, stream) => {
        if (streamError) return reject(streamError);
        const chunks = [];
        stream.on("data", (chunk) => chunks.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => {
          entries.push([entry.fileName, Buffer.concat(chunks)]);
          zip.readEntry();
        });
      });
    });
    zip.on("end", () => resolve(entries));
    zip.readEntry();
  });
});

const args = { url: "https://portal.example.test", json: true };

test("statement list displays the incoming amount", async () => {
  await withFakePortal([
    ["/reconcile/statements", (request) => {
      assert.equal(new URL(request.url).searchParams.get("period"), "2026-10");
      return { items: [{ id: "stmt-finom", accountId: "finom", period: "2026-10", rowCount: 7, incomingCount: 1, incomingTotal: "1234.56" }] };
    }],
  ], async () => {
    const io = { lines: [], print(line) { this.lines.push(String(line)); } };
    await commands.statements({ ...args, json: false, period: "2026-10" }, io);
    assert.match(io.lines[0], /7 rows \(1234\.56 incoming\)/);
  });
});

test("PDF upload stores the raw statement, parses it and saves rows for matching", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-test-"));
  const path = join(directory, "statement.pdf");
  await writeFile(path, "%PDF-1.4 synthetic statement bytes");
  const parsedRows = [{ date: "2026-10-05", amount: "1000.00", currency: "EUR", counterparty: "Transfer from Sponsor One", reference: "20261012" }];
  await withFakePortal([
    ["https://private.example.test/object", ""],
    ["/documents/prepare", (request) => {
      const body = JSON.parse(request.options.body);
      assert.equal(body.documentType, "bank-statement");
      assert.equal(body.accountId, "revolut");
      assert.equal(body.statementMonth, "2026-10");
      assert.equal(body.originalFilename, "statement.pdf");
      assert.equal(body.contentType, "application/pdf");
      assert.match(body.idempotencyKey, /^bank-statement-[0-9a-f]{64}$/);
      return { document: { id: "stmt-doc" }, uploadUrl: "https://private.example.test/object", uploadHeaders: { "content-type": "application/pdf" } };
    }],
    ["/documents/stmt-doc/complete", { document: { id: "stmt-doc" } }],
    ["/reconcile/statements/import", (request) => {
      const body = JSON.parse(request.options.body);
      assert.equal(body.documentId, "stmt-doc"); assert.equal(body.account, "revolut"); assert.equal(body.period, "2026-10");
      assert.equal(body.rows, undefined, "rows are parsed by the server, never supplied by the CLI");
      return { committed: true, statements: [{ id: "stmt-1", period: "2026-10", rowCount: 1 }], balances: [], summaries: [] };
    }],
  ], async (calls) => {
    const result = await upload({ ...args, file: path, account: "revolut", period: "2026-10" }, {});
    assert.equal(result.documentId, "stmt-doc");
    assert.equal(result.statements[0].id, "stmt-1");
    const put = calls.find((call) => call.method === "PUT");
    assert.ok(put && Buffer.isBuffer(put.body) && put.body.length > 0);
    assert.equal(put.headers.Authorization, undefined);
  });
  await rm(directory, { recursive: true, force: true });
});

test("upload stores a Finom CSV statement and imports it under the named account", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-csv-"));
  const path = join(directory, "finom-statement.csv");
  await writeFile(path, [
    "Completed date,Counterparty name,Reference,Amount,Balance",
    "05.10.2026 08:00:00,Sponsor Three Ltd,202610/03,1 000.00,3 000.00",
  ].join("\n"));
  try {
    await withFakePortal([
      ["/documents/prepare", (request) => {
        const body = JSON.parse(request.options.body);
        assert.equal(body.documentType, "bank-statement");
        assert.equal(body.accountId, "finom");
        assert.equal(body.statementMonth, "2026-10");
        assert.equal(body.originalFilename, "finom-statement.csv");
        assert.equal(body.contentType, "text/csv");
        assert.match(body.idempotencyKey, /^bank-statement-[0-9a-f]{64}$/);
        return { outcome: "existing", document: { id: "finom-csv-doc" } };
      }],
      ["/reconcile/statements/import", (request) => {
        const body = JSON.parse(request.options.body);
        assert.equal(body.documentId, "finom-csv-doc"); assert.equal(body.account, "finom"); assert.equal(body.rows, undefined, "rows are parsed by the server, never supplied by the CLI");
        return { committed: true, statements: [{ id: "stmt-finom-csv", period: "2026-10", rowCount: 1 }], balances: [], summaries: [] };
      }],
    ], async () => {
      assert.equal(commands["upload-statement"], upload, "upload-statement is the same upload flow under its own name");
      const result = await upload({ ...args, file: path, account: "finom", period: "2026-10" }, {});
      assert.equal(result.documentId, "finom-csv-doc");
      assert.equal(result.statements[0].id, "stmt-finom-csv");
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("upload refuses XLSX, PDF-mislabeled and binary CSV statements with a usage exit code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-pdf-only-"));
  try {
    const xlsx = join(directory, "statement.xlsx");
    await writeFile(xlsx, "synthetic bank export");
    await assert.rejects(
      upload({ ...args, file: xlsx, account: "revolut", period: "2026-10" }, {}),
      (error) => {
        assert.match(error.message, /PDF files only/);
        assert.equal(exitCodeFor(error), EXIT.usage);
        return true;
      },
    );
    const invalidPdf = join(directory, "not-a-pdf.pdf");
    await writeFile(invalidPdf, "Date,Amount\n2026-10-01,1.00\n");
    await assert.rejects(
      upload({ ...args, file: invalidPdf, account: "revolut", period: "2026-10" }, {}),
      (error) => {
        assert.match(error.message, /PDF files only/);
        assert.equal(exitCodeFor(error), EXIT.usage);
        return true;
      },
    );
    const binaryCsv = join(directory, "renamed-binary.csv");
    await writeFile(binaryCsv, Buffer.from("PK\u0003\u0004synthetic workbook with NUL \u0000 bytes"));
    await assert.rejects(
      upload({ ...args, file: binaryCsv, account: "finom", period: "2026-10" }, {}),
      (error) => {
        assert.match(error.message, /not a readable CSV statement export/);
        assert.equal(exitCodeFor(error), EXIT.usage);
        return true;
      },
    );
    const receiptCsv = join(directory, "receipt.csv");
    await writeFile(receiptCsv, "Invoice,Total\n2026-101,12.00\n");
    await withFakePortal([], async () => {
      await assert.rejects(
        attachDoc({ ...args, _: ["ledger:ledger-x", receiptCsv], period: "2026-10" }, {}),
        (error) => {
          assert.match(error.message, /invoices, receipts and proof screenshots must be PDF files/);
          assert.equal(exitCodeFor(error), EXIT.usage);
          return true;
        },
      );
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("parse previews a stored statement read-only and requires an account", async () => {
  await withFakePortal([
    ["/reconcile/statements/parse", (request) => {
      const body = JSON.parse(request.options.body);
      assert.equal(body.account, "revolut");
      assert.equal(body.documentId, "stmt-doc-2025-01");
      return { accountId: "revolut", documentId: "stmt-doc-2025-01", rowCount: 8, incomingCount: 2, incomingTotal: "3000.00", rows: [], warnings: ["line 42: skipped a summary line"], balances: [
        { wallet: "EUR", currency: "EUR", amount: "1971.39", asOf: "2025-01-31" },
        { wallet: "USD", currency: "USD", amount: "23.47", asOf: "2025-01-31" },
      ] };
    }],
  ], async (calls) => {
    const io = { lines: [], print(line) { this.lines.push(String(line)); } };
    const result = await commands.parse({ ...args, json: false, account: "revolut", _: ["stmt-doc-2025-01"] }, io);
    assert.equal(result.rowCount, 8);
    assert.equal(calls.length, 1);
    assert.match(io.lines[0], /8 rows, 2 incoming, incoming total 3000\.00 across revolut; nothing stored\./);
    assert.match(io.lines[1], /balance EUR 1971\.39 EUR as of 2025-01-31/);
    assert.match(io.lines[2], /balance USD 23\.47 USD as of 2025-01-31/);
    assert.match(io.lines[3], /warning: line 42/);
  });

  await assert.rejects(
    () => commands.parse({ ...args, _: ["stmt-doc-2025-01"] }, {}),
    (error) => /--account must be one of/.test(error.message) && exitCodeFor(error) === EXIT.usage,
  );
  await assert.rejects(
    () => commands.parse({ ...args, account: "revolut", _: [] }, {}),
    (error) => /Usage: dataops reconcile parse/.test(error.message) && exitCodeFor(error) === EXIT.usage,
  );
});

test("attach-doc accepts a bare ledger ID and links evidence without creating another ledger row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-ledger-doc-"));
  const path = join(directory, "receipt.pdf");
  await writeFile(path, "%PDF-1.4 synthetic receipt");
  const ledgerId = "f1e8e2d7fefdfa49b5222b60b61d6dcc6b2acdba1078a3058965665effaf6bb7";
  try {
    await withFakePortal([
      ["https://private.example.test/object", ""],
      ["/documents/prepare", { document: { id: "receipt-doc" }, uploadUrl: "https://private.example.test/object", uploadHeaders: { "content-type": "application/pdf" } }],
      ["/documents/receipt-doc/complete", { document: { id: "receipt-doc" } }],
      ["/reconcile/months/2026-10/document", (request) => {
        assert.deepEqual(JSON.parse(request.options.body), { transactionId: ledgerId, documentId: "receipt-doc" });
        return { id: "link-1", outcome: "created" };
      }],
    ], async (calls) => {
      const result = await attachDoc({ ...args, _: [ledgerId, path], period: "2026-10" }, {});
      assert.equal(result.documentId, "receipt-doc");
      assert.ok(!calls.some((call) => call.url.endsWith("/ledger") && call.method === "POST"));
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("attach-doc on a paired bank row reports the existing ledger row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-paired-doc-"));
  const path = join(directory, "receipt.pdf");
  const bankKey = "revolut:paired-bank-row";
  const ledgerId = "f1e8e2d7fefdfa49b5222b60b61d6dcc6b2acdba1078a3058965665effaf6bb7";
  const io = { lines: [], print(line) { this.lines.push(String(line)); } };
  await writeFile(path, "%PDF-1.4 synthetic receipt");
  try {
    await withFakePortal([
      ["https://private.example.test/object", ""],
      ["/documents/prepare", { document: { id: "paired-receipt" }, uploadUrl: "https://private.example.test/object", uploadHeaders: { "content-type": "application/pdf" } }],
      ["/documents/paired-receipt/complete", { document: { id: "paired-receipt" } }],
      ["/reconcile/months/2026-10/ledger", (request) => {
        assert.deepEqual(JSON.parse(request.options.body), { bankKey, documentId: "paired-receipt" });
        return { transaction: { id: ledgerId }, duplicate: true, paired: true };
      }],
    ], async (calls) => {
      const result = await attachDoc({ ...args, json: false, _: [bankKey, path], period: "2026-10" }, io);
      assert.equal(result.transaction.id, ledgerId);
      assert.equal(result.paired, true);
      assert.ok(calls.some((call) => call.url.endsWith("/ledger") && call.method === "POST"));
      assert.match(io.lines.at(-1), new RegExp(`paired ledger row ${ledgerId}`));
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const row of ["receipt-7aceb67624c4496bd10f1ffdb70e0f21f9974b2f", "ledger:receipt-7aceb67624c4496bd10f1ffdb70e0f21f9974b2f"]) {
  test(`attach-doc resolves ${row} as an existing ledger row, not a bank key`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-receipt-doc-"));
    const path = join(directory, "receipt.pdf");
    await writeFile(path, "%PDF-1.4 synthetic receipt");
    try {
      await withFakePortal([
        ["https://private.example.test/object", ""],
        ["/documents/prepare", { document: { id: "receipt-doc" }, uploadUrl: "https://private.example.test/object", uploadHeaders: { "content-type": "application/pdf" } }],
        ["/documents/receipt-doc/complete", { document: { id: "receipt-doc" } }],
        ["/reconcile/months/2026-10/document", (request) => {
          assert.deepEqual(JSON.parse(request.options.body), { transactionId: "receipt-7aceb67624c4496bd10f1ffdb70e0f21f9974b2f", documentId: "receipt-doc" });
          return { id: "link-1", outcome: "created" };
        }],
      ], async (calls) => {
        await attachDoc({ ...args, _: [row, path], period: "2026-10" }, {});
        assert.ok(!calls.some((call) => call.url.endsWith("/ledger")));
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("void-ledger and restore-ledger require --yes to confirm and preserve explicit reasons", async () => {
  const sent = [];
  await withFakePortal([
    ["/reconcile/months/2026-10/void-ledger", (request) => {
      const body = JSON.parse(request.options.body);
      sent.push({ action: "void-ledger", ...body });
      return { mode: body.confirm ? "voided" : "dry-run", voided: body.confirm, row: { date: "2026-10-01", amount: "48.32", currency: "USD", counterparty: "Teachable" }, holds: [] };
    }],
    ["/reconcile/months/2026-10/restore-ledger", (request) => {
      const body = JSON.parse(request.options.body);
      sent.push({ action: "restore-ledger", ...body });
      return { mode: body.confirm ? "restored" : "dry-run", restored: body.confirm, row: { date: "2026-10-01", amount: "48.32", currency: "USD", counterparty: "Teachable" } };
    }],
  ], async () => {
    const base = { ...args, _: ["ledger:dup-id"], period: "2026-10", reason: "duplicate of retained row", duplicateOf: "ledger:keep-id" };
    const dry = await voidLedger(base, { print() {} });
    assert.equal(dry.mode, "dry-run");
    const applied = await voidLedger({ ...base, yes: true }, { print() {} });
    assert.equal(applied.mode, "voided");
    const restoreDry = await restoreLedger({ ...args, _: ["ledger:dup-id"], period: "2026-10", reason: "restore after review" }, { print() {} });
    assert.equal(restoreDry.mode, "dry-run");
    const restored = await restoreLedger({ ...args, _: ["ledger:dup-id"], period: "2026-10", reason: "restore after review", yes: true }, { print() {} });
    assert.equal(restored.mode, "restored");
  });
  assert.deepEqual(sent, [
    { action: "void-ledger", transactionId: "dup-id", reason: "duplicate of retained row", duplicateOf: "keep-id", confirm: false },
    { action: "void-ledger", transactionId: "dup-id", reason: "duplicate of retained row", duplicateOf: "keep-id", confirm: true },
    { action: "restore-ledger", transactionId: "dup-id", reason: "restore after review", confirm: false },
    { action: "restore-ledger", transactionId: "dup-id", reason: "restore after review", confirm: true },
  ]);
  assert.ok(commands["void-ledger"]);
  assert.ok(commands["restore-ledger"]);
  assert.equal(commands["delete-row"], undefined);
});

test("correct-eur previews by default, applies only with the preview lock, and sends explicit components", async () => {
  const sent = [];
  await withFakePortal([
    ["/reconcile/months/2026-11/correct-eur-components", (request) => {
      const body = JSON.parse(request.options.body);
      sent.push(body);
      return { mode: body.confirm ? "corrected" : "dry-run", expectedUpdatedAt: "2026-11-12T10:00:00.000Z", changes: { grossAmountEur: { from: "480.10", to: "461.86" } }, holds: [] };
    }],
  ], async () => {
    const base = { ...args, _: ["ledger:row-1"], period: "2026-11", reason: "stale components", proof: "synthetic-bank-proof", gross: "461.86" };
    assert.equal((await correctEur(base, { print() {} })).mode, "dry-run");
    await assert.rejects(() => correctEur({ ...base, apply: true }, { print() {} }), /expected-updated-at/);
    assert.equal((await correctEur({ ...base, apply: true, expectedUpdatedAt: "2026-11-12T10:00:00.000Z" }, { print() {} })).mode, "corrected");
    await assert.rejects(() => correctEur({ ...base, proof: undefined }, { print() {} }), /--proof is required/);
  });
  assert.deepEqual(sent, [
    { transactionId: "row-1", reason: "stale components", proof: "synthetic-bank-proof", confirm: false, components: { grossAmountEur: "461.86" } },
    { transactionId: "row-1", reason: "stale components", proof: "synthetic-bank-proof", confirm: true, components: { grossAmountEur: "461.86" }, expectedUpdatedAt: "2026-11-12T10:00:00.000Z" },
  ]);
  assert.ok(commands["correct-eur"]);
});

test("reconcile note updates the existing ledger comment", async () => {
  await withFakePortal([
    ["/api/bookkeeping/transactions/ledger%2Fid", (request) => {
      assert.equal(request.options.method, "PUT");
      assert.deepEqual(JSON.parse(request.options.body), { comment: "Refund for duplicate charge" });
      return { id: "ledger/id", comment: "Refund for duplicate charge" };
    }],
  ], async () => {
    const result = await note({ ...args, _: ["ledger/id"], note: "Refund for duplicate charge" }, {});
    assert.equal(result.comment, "Refund for duplicate charge");
  });
});

test("server PDF parser errors stop CLI upload before statement rows are saved", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-parse-failure-"));
  const path = join(directory, "statement.pdf");
  await writeFile(path, "%PDF-1.4 synthetic statement bytes");
  let calls = [];
  try {
    await assert.rejects(
      withFakePortal([
        ["https://private.example.test/object", ""],
        ["/documents/prepare", { document: { id: "bad-statement" }, uploadUrl: "https://private.example.test/object", uploadHeaders: { "content-type": "application/pdf" } }],
        ["/documents/bad-statement/complete", { document: { id: "bad-statement" } }],
        ["/reconcile/statements/import", new Response(JSON.stringify({ error: "statement.pdf: line 12, source text \\\"broken row\\\": amount unreadable" }), { status: 422 })],
      ], async (recorded) => {
        calls = recorded;
        await upload({ ...args, file: path, account: "revolut", period: "2026-10" }, {});
      }),
      (error) => {
        assert.match(error.message, /line 12/);
        assert.equal(exitCodeFor(error), EXIT.invalid);
        return true;
      },
    );
    assert.ok(!calls.some((call) => call.url.endsWith("/api/reconcile/statements") && call.method === "POST"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("confirm links an unclaimed ledger row the way sponsors link-payment does, dry-run by default", async () => {
  const reportPayload = {
    period: "2026-10",
    matched: [{
      matchId: "abc123def4567890", statementId: "stmt-1", rowIndex: 0,
      row: { date: "2026-10-05", amount: "1000.00", currency: "EUR", counterparty: "Organization One" },
      dealId: "deal-one", dealName: "Deal One", invoiceNumber: "202610/12",
      strategy: "invoice-number", confidence: "exact", transactionId: "ledger-1",
    }],
    ambiguous: [], unmatchedIncoming: [], missingPayments: [],
  };
  await withFakePortal([
    ["/reconcile/report", reportPayload],
    ["/deals/deal-one/finance/candidates/payments", { items: [{ id: "ledger-1", effectiveDate: "2026-10-05", amount: "1000.00", currency: "EUR", identityToken: "payment-identity" }] }],
    ["/deals/deal-one", { version: 3 }],
    ["/deals/deal-one/finance", { finance: { version: 7, currency: "EUR" } }],
    ["/deals/deal-one/finance/payments", { projection: { paymentState: "paid" } }],
  ], async (calls) => {
    const dry = await confirm({ ...args, _: ["abc123def4567890"], period: "2026-10" }, {});
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.paymentMode, "link");
    assert.ok(!calls.some((call) => call.method === "POST"));

    const applied = await confirm({ ...args, _: ["abc123def4567890"], period: "2026-10", apply: true }, {});
    assert.equal(applied.mode, "apply");
    assert.equal(applied.paymentState, "paid");
    assert.equal(applied.thankYou?.status, "required");
    assert.equal(applied.thankYou?.sendPolicy, "send-with-template");
    assert.equal(applied.thankYou?.templateId, "template.finance.bookkeeping.email-to-sponsor-when-payment-has-been-received");
    assert.equal(applied.thankYou?.context?.whatWasPaid, "invoice 202610/12");
    assert.equal(applied.nextStep?.code, "thank-sponsor");
    const post = calls.filter((call) => call.method === "POST").at(-1);
    assert.ok(post.url.endsWith("/deals/deal-one/finance/payments"));
    assert.deepEqual(JSON.parse(post.body), { dealVersion: 3, expectedVersion: 7, sourceId: "ledger-1", identityToken: "payment-identity" });
    assert.match(post.headers["Idempotency-Key"], /^reconcile-abc123def4567890-link$/);
    const writes = calls.filter((call) => call.method === "POST").length;
    await confirm({ ...args, _: ["abc123def4567890"], period: "2026-10", apply: true }, {});
    assert.equal(calls.filter((call) => call.method === "POST").length, writes + 1);
    const replay = calls.filter((call) => call.method === "POST").at(-1);
    assert.equal(replay.headers["Idempotency-Key"], post.headers["Idempotency-Key"]);
  });
});

test("confirm records a receipt when the statement row has no ledger twin", async () => {
  const reportPayload = {
    period: "2026-10",
    matched: [{
      matchId: "fffafffff4567890", statementId: "stmt-2", rowIndex: 2,
      row: { date: "2026-10-06", amount: "500.00", currency: "EUR", counterparty: "Organization Two", reference: "202602/7" },
      dealId: "deal-two", dealName: "Deal Two", strategy: "alias", confidence: "strong",
    }],
    ambiguous: [], unmatchedIncoming: [], missingPayments: [],
  };
  await withFakePortal([
    ["/reconcile/report", reportPayload],
    ["/deals/deal-two", { version: 1 }],
    ["/deals/deal-two/finance", { finance: { version: 2 } }],
    ["/finance/receipts", { projection: { paymentState: "paid" } }],
  ], async (calls) => {
    const dry = await confirm({ ...args, _: ["fffafffff4567890"] }, {});
    assert.equal(dry.mode, "dry-run");
    const applied = await confirm({ ...args, _: ["fffafffff4567890"], apply: true }, {});
    assert.equal(applied.paymentMode, "receive");
    const post = calls.filter((call) => call.method === "POST").at(-1);
    assert.ok(post.url.endsWith("/deals/deal-two/finance/receipts"));
    const body = JSON.parse(post.body);
    assert.equal(body.receivedOn, "2026-10-06");
    assert.equal(body.amount, "500.00");
    assert.equal(body.currency, "EUR");
    assert.equal(body.counterparty, "Organization Two");
    assert.equal(body.reference, "statement:stmt-2:2:202602/7");
  });
});

test("the month-end report round-trips and alias registry commands hit the reconcile API", async () => {
  await withFakePortal([
    ["/reconcile/report", { period: "2026-10", statements: [], matched: [], ambiguous: [], unmatchedIncoming: [], missingPayments: [], coverage: { daysInPeriod: 31, accounts: [], accountsWithoutStatement: [] }, totals: { incomingCount: 0, matchedCount: 0, unmatchedCount: 0, ambiguousCount: 0 } }],
    ["/reconcile/aliases", { items: [{ id: "alias-1", alias: "OMANE", sponsor: "Organization Two" }] }],
  ], async () => {
    const month = await report({ ...args, period: "2026-10" }, {});
    assert.equal(month.period, "2026-10");
    const listed = await aliases(args, {});
    assert.equal(listed.items[0].alias, "OMANE");
  });
  await withFakePortal([
    ["/reconcile/aliases", (request) => request.options.method === "POST"
      ? { alias: { id: "alias-1", alias: "OMANE", sponsor: "Organization Two" } }
      : { deleted: "alias-1" }],
  ], async (calls) => {
    const added = await alias({ ...args, _: ["add", "OMANE"], sponsor: "Organization Two" }, {});
    assert.equal(added.alias.sponsor, "Organization Two");
    const removed = await alias({ ...args, _: ["remove", "alias-1"] }, {});
    assert.equal(removed.deleted, "alias-1");
    const post = calls.find((call) => call.method === "POST");
    assert.deepEqual(JSON.parse(post.body), { alias: "OMANE", sponsor: "Organization Two" });
  });
});

test("the text reconcile report includes non-sponsor platform payouts", async () => {
  const payout = {
    id: "income-1",
    transactionDate: "2026-10-01",
    incomePeriod: "2026-10",
    addedAt: "2026-11-01",
    counterparty: "Synthetic Learning Platform",
    amount: "17.25",
    currency: "USD",
    reference: "synthetic-ref-2026-10-01",
    category: "Affiliate income",
    comment: "Synthetic affiliate payout; test statement SYN-1.",
  };
  await withFakePortal([
    ["/reconcile/report", {
      period: "2026-10",
      statements: [],
      platformPayouts: [payout],
      matched: [],
      ambiguous: [],
      unmatchedIncoming: [],
      missingPayments: [],
      coverage: { daysInPeriod: 31, accounts: [], accountsWithoutStatement: [] },
      totals: { incomingCount: 0, matchedCount: 0, unmatchedCount: 0, ambiguousCount: 0 },
    }],
  ], async () => {
    const io = { lines: [], print(line) { this.lines.push(String(line)); } };
    const result = await report({ ...args, json: false, period: "2026-10" }, io);
    assert.equal(result.platformPayouts[0].reference, "synthetic-ref-2026-10-01");
    assert.match(io.lines.join("\n"), /Platform payouts \(1\)/);
    assert.match(io.lines.join("\n"), /2026-10-01  17\.25 USD  Synthetic Learning Platform.*reference synthetic-ref-2026-10-01/);
    assert.match(io.lines.join("\n"), /added 2026-11-01/);
  });
});

test("upload accepts a Finom PDF and stores its closing balance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-test-"));
  const path = join(directory, "finom.pdf");
  await writeFile(path, "%PDF-1.4 synthetic Finom statement");
  const rows = [{ date: "2026-10-05", amount: "1000.00", currency: "EUR", counterparty: "Sponsor Three Ltd", reference: "202610/03" }];
  const parsedBalances = [{ currency: "EUR", amount: "3000.00", asOf: "2026-10-05" }];
  await withFakePortal([
    ["/documents/prepare", { outcome: "existing", document: { id: "finom-doc" } }],
    ["/reconcile/statements/import", (request) => {
      const body = JSON.parse(request.options.body);
      assert.equal(body.account, "finom"); assert.equal(body.documentId, "finom-doc"); assert.equal(body.rows, undefined);
      return { committed: true, statements: [{ id: "stmt-finom", period: "2026-10", rowCount: 1 }], balances: parsedBalances, summaries: [] };
    }],
    ["/reconcile/balances", (request) => {
      assert.match(request.url, /account=finom/);
      return { items: [{ accountId: "finom", statementId: "stmt-finom", ...parsedBalances[0] }] };
    }],
  ], async () => {
    const printed = [];
    const result = await upload({ url: args.url, file: path, account: "finom", period: "2026-10" }, { print: (line) => printed.push(line) });
    assert.equal(result.statements[0].id, "stmt-finom");
    assert.ok(printed.some((line) => line === "balance 3000.00 EUR as of 2026-10-05"), printed.join("\n"));
    const listed = await balances({ ...args, account: "finom" }, {});
    assert.equal(listed.items[0].amount, "3000.00");
  });
  await rm(directory, { recursive: true, force: true });
});

test("upload --by-month stores all Revolut currency wallets as one statement per month", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-test-"));
  const path = join(directory, "year.pdf");
  await writeFile(path, "%PDF-1.4 synthetic Revolut year statement");
  const rows = [
    { date: "2026-09-30", amount: "-5.00", currency: "USD", counterparty: "A", wallet: "USD" },
    { date: "2026-10-01", amount: "10.00", currency: "EUR", counterparty: "B" },
    { date: "2026-10-02", amount: "-1.00", currency: "EUR", counterparty: "C" },
    { date: "2026-10-02", amount: "2.00", currency: "USD", counterparty: "D", wallet: "USD" },
  ];
  await withFakePortal([
    ["/documents/prepare", { outcome: "existing", document: { id: "year-doc" } }],
    ["/reconcile/statements/import", (request) => {
      const body = JSON.parse(request.options.body);
      assert.equal(body.documentId, "year-doc"); assert.equal(body.period, undefined);
      assert.equal(body.rows, undefined);
      return { committed: true, statements: [{ id: "sep", period: "2026-09", rowCount: 1 }, { id: "oct", period: "2026-10", rowCount: 3 }], balances: [], summaries: [] };
    }],
  ], async (calls) => {
    const result = await upload({ ...args, file: path, account: "revolut", period: "2026-10", byMonth: true }, {});
    assert.equal(result.statements.length, 2);
    assert.equal(calls.filter((call) => call.url.endsWith("/reconcile/statements/import")).length, 1, "wallets/months are one server-side atomic batch");
    assert.ok(!calls.some((call) => call.url.endsWith("/reconcile/statements")));
  });
  await rm(directory, { recursive: true, force: true });
});

test("statement preview does not commit and --replace confirms a current server digest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-statement-replace-"));
  const path = join(directory, "invented.pdf");
  await writeFile(path, "%PDF-invented source");
  const headers = { issueDate: "2028-04-05", from: "2028-03-01", to: "2028-03-31", openingBalances: [{ asOf: "2028-03-01", amount: "100.00", currency: "EUR" }], balances: [{ asOf: "2028-03-31", amount: "76.50", currency: "EUR" }] };
  const preview = { digest: "invented-current-digest", requiresConfirmation: true, replacements: [{ period: "2028-03", difference: { identical: true, added: [], removed: [], balancesChanged: false, periodChanged: false, existing: [headers], candidate: { ...headers, issueDate: "2028-04-09" } } }], message: "Existing statement; no differences. Replace?" };
  try {
    await withFakePortal([
      ["/documents/prepare", { outcome: "existing", document: { id: "invented-source" } }],
      ["/reconcile/statements/import", (request) => {
        const body = JSON.parse(request.options.body);
        if (body.replace) { assert.equal(body.previewDigest, preview.digest); return { committed: true, statements: [{ id: "replacement" }] }; }
        assert.equal(body.preview, true); return { committed: false, preview, statements: [] };
      }],
    ], async (calls) => {
      const lines = [];
      const kept = await upload({ ...args, json: false, file: path, preview: true }, { print: (line) => lines.push(line) });
      assert.equal(kept.committed, false);
      assert.ok(lines.some((line) => line.includes("Existing: Issue date 2028-04-05; From 2028-03-01; To 2028-03-31; Opening 2028-03-01 main 100.00 EUR; Closing 2028-03-31 main 76.50 EUR")));
      assert.ok(lines.some((line) => line.includes("Incoming: Issue date 2028-04-09; From 2028-03-01; To 2028-03-31; Opening 2028-03-01 main 100.00 EUR; Closing 2028-03-31 main 76.50 EUR")));
      const replaced = await upload({ ...args, file: path, replace: true }, {});
      assert.equal(replaced.committed, true);
      assert.equal(calls.filter((call) => call.body && JSON.parse(call.body).replace === true).length, 1);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const monthPayload = {
  period: "2026-10", state: "open", blockers: 1, statements: [{ id: "s1", accountId: "finom", from: "2026-10-01", to: "2026-10-31" }],
  counters: { rows: 2, matched: 1, bankWithoutInvoice: 0, ledgerWithoutBank: 1, amountMismatch: 0, needsReview: 0, exceptions: 0 },
  rows: [
    { id: "bank-1", date: "2026-10-02", status: "matched", counterparty: "Example Cloud", amount: "-48.60", currency: "EUR", bank: { accountId: "finom", date: "2026-10-02", amount: "-48.60", currency: "EUR" }, ledger: { id: "ledger-cloud", date: "2026-10-01", amount: "-48.60", currency: "EUR" }, documents: [{ id: "doc-cloud" }], pairBasis: "exact", confidence: "exact" },
    { id: "ledger:ledger-google", date: "2026-10-14", status: "payment-proof-missing", counterparty: "Google", amount: "-1.99", currency: "EUR", ledger: { id: "ledger-google", date: "2026-10-14", amount: "-1.99", currency: "EUR" }, documents: [{ id: "doc-google" }], missing: "no bank transaction in the uploaded statements; upload a payment proof for this row" },
  ],
};

test("month prints missing sides first and the per-row proof attaches to that ledger row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-test-"));
  const path = join(directory, "google-payment.pdf");
  await writeFile(path, "%PDF-1.4 synthetic proof");
  await withFakePortal([
    ["/reconcile/months/2026-10/proof", (request) => {
      assert.deepEqual(JSON.parse(request.options.body), { transactionId: "ledger-google", documentId: "proof-doc" });
      return { month: { period: "2026-10" } };
    }],
    ["/reconcile/months/2026-10", monthPayload],
    ["/documents/prepare", (request) => {
      const body = JSON.parse(request.options.body);
      assert.equal(body.documentType, "other-evidence");
      assert.equal(body.accountId, undefined);
      return { outcome: "existing", document: { id: "proof-doc" } };
    }],
  ], async () => {
    const printed = [];
    await commands.month({ url: args.url, _: ["2026-10"] }, { print: (line) => printed.push(line) });
    assert.match(printed[1], /1 without payment proof/);
    const firstRow = printed.findIndex((line) => /^2026-10-/.test(line));
    assert.match(printed[firstRow], /payment-proof-missing/);
    assert.ok(printed.some((line) => /missing: no bank transaction/.test(line)));
    const result = await commands["attach-proof"]({ ...args, _: ["ledger-google", path], period: "2026-10" }, {});
    assert.equal(result.documentId, "proof-doc");
  });
  await rm(directory, { recursive: true, force: true });
});

test("close shows the blocking rows when the portal refuses", async () => {
  await withFakePortal([], async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "Month 2026-10 cannot close: 1 rows lack a side", blockers: [{ id: "ledger:ledger-google", date: "2026-10-14", status: "payment-proof-missing", amount: "-1.99", currency: "EUR", counterparty: "Google", missing: "upload a payment proof" }] }), { status: 409 });
    const printed = [];
    try {
      await assert.rejects(commands.close({ url: args.url, _: ["2026-10"] }, { print: (line) => printed.push(line) }), /cannot close/);
    } finally {
      globalThis.fetch = original;
    }
    assert.ok(printed.some((line) => /payment-proof-missing -1.99 EUR Google — upload a payment proof/.test(line)), printed.join("\n"));
  });
});

test("attach-proof sends the processor date, its reference, and the linked funding movement together", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-processor-test-"));
  const path = join(directory, "processor-payment.pdf");
  await writeFile(path, "%PDF-1.4 synthetic proof");
  try {
    await withFakePortal([
      ["/documents/prepare", { outcome: "existing", document: { id: "proof-doc" } }],
      ["/reconcile/months/2026-10/proof", (request) => {
        assert.deepEqual(JSON.parse(request.options.body), {
          transactionId: "ledger-vendor", documentId: "proof-doc", processedOn: "2026-10-31",
          fundingBankKey: "funding-row", processorReference: "payment-123",
        });
        return { month: { period: "2026-10" } };
      }],
    ], async (calls) => {
      const base = { ...args, _: ["ledger-vendor", path], period: "2026-10", json: true };
      await assert.rejects(() => commands["attach-proof"]({ ...base, "processed-on": "2026-10-31" }, {}), /together/);
      assert.equal(calls.length, 0);
      await commands["attach-proof"]({ ...base, "processed-on": "2026-10-31", "funding-bank-key": "funding-row",
        "processor-reference": "payment-123" }, {});
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package writes the month folder layout from the manifest and never sends anything", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-test-"));
  const stalePath = join(directory, "2026-10/expenses/2030-01_stale-unpaid-invoice.pdf");
  await mkdir(join(directory, "2026-10/expenses"), { recursive: true });
  await writeFile(stalePath, "pre-existing synthetic file");
  await withFakePortal([
    ["/reconcile/months/2026-10/package", { reportPeriod: "2026-10", period: "2026-10", state: "closed", draft: false, csv: "date,status\n", entries: [
      { path: "2026-10/2026-10_reconciliation_datatalksclub.csv", kind: "report" },
      { path: "2026-10/statements/2026-10_finom-main_statement.csv", kind: "statement", documentId: "doc-stmt" },
      { path: "2026-10/expenses/2026-10-14_example-vendor_hosting_8.00EUR.pdf", kind: "invoice", documentId: "doc-google" },
      { path: "2026-10/expenses/2026-10-15_synthetic-vendor_example-service_9.00EUR.pdf", kind: "invoice", invoiceId: "synthetic-invoice" },
      { path: "2026-10/statements/2026-10-14_example-vendor_payment-proof-hosting_8.00EUR.pdf", kind: "proof", documentId: "doc-proof" },
    ] }],
    ["/documents/doc-stmt/download", { downloadUrl: "https://private.example.test/stmt" }],
    ["/documents/doc-google/download", { downloadUrl: "https://private.example.test/google" }],
    ["/documents/doc-proof/download", { downloadUrl: "https://private.example.test/proof" }],
    ["/api/bookkeeping/invoices/synthetic-invoice/document", { url: "https://private.example.test/invoice" }],
    ["https://private.example.test/", "synthetic-bytes"],
  ], async (calls) => {
    const result = await commands.package({ ...args, _: ["2026-10"], out: directory, json: true }, {});
    assert.equal(result.zip, join(directory, "datatalksclub-2026-10.zip"));
    assert.deepEqual(result.written, [
      "2026-10/2026-10_reconciliation_datatalksclub.csv",
      "2026-10/statements/2026-10_finom-main_statement.csv",
      "2026-10/expenses/2026-10-14_example-vendor_hosting_8.00EUR.pdf",
      "2026-10/expenses/2026-10-15_synthetic-vendor_example-service_9.00EUR.pdf",
      "2026-10/statements/2026-10-14_example-vendor_payment-proof-hosting_8.00EUR.pdf",
    ]);
    assert.equal(await (await import("node:fs/promises")).readFile(join(directory, "2026-10/statements/2026-10-14_example-vendor_payment-proof-hosting_8.00EUR.pdf"), "utf8"), "synthetic-bytes");
    assert.equal(await (await import("node:fs/promises")).readFile(join(directory, "2026-10/expenses/2026-10-15_synthetic-vendor_example-service_9.00EUR.pdf"), "utf8"), "synthetic-bytes");
    const zipped = await archiveEntries(result.zip);
    assert.deepEqual(zipped.map(([path]) => path).sort(), [...result.written].sort());
    assert.ok(!zipped.some(([path]) => path.endsWith("2030-01_stale-unpaid-invoice.pdf")));
    assert.equal(await readFile(stalePath, "utf8"), "pre-existing synthetic file");
    assert.equal(zipped.find(([path]) => path.endsWith("statements/2026-10-14_example-vendor_payment-proof-hosting_8.00EUR.pdf"))?.[1].toString(), "synthetic-bytes");
    assert.match(zipped.find(([path]) => path.endsWith("reconciliation_datatalksclub.csv"))?.[1].toString() || "", /date,status/);
    assert.ok(!calls.some((call) => call.method === "POST"), "building a package never writes");
  });
  await rm(directory, { recursive: true, force: true });
});

test("package refuses to present an incomplete manifest as ready", async () => {
  await withFakePortal([[
    "/reconcile/months/2026-10/package",
    { reportPeriod: "2026-10", period: "2026-10", state: "open", draft: true, csv: "date,status\n", entries: [], blockers: [{ rowId: "ledger-1", reference: "invoice-1", reason: "expected invoice document is missing" }] },
  ]], async () => {
    await assert.rejects(commands.package({ ...args, _: ["2026-10"], draft: true }, {}), /Package is incomplete: 1 blocker\(s\) prevent export/);
  });
});

test("package rejects manifest paths that can escape the output month before writing files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-path-test-"));
  const absoluteOutsidePath = join(tmpdir(), `dataops-outside-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  try {
    for (const path of [
      "2026-10/../../outside.txt",
      absoluteOutsidePath,
      "C:\\temp\\dataops-outside.txt",
      "2026-10\\..\\outside.txt",
    ]) {
      await withFakePortal([[
        "/reconcile/months/2026-10/package",
        { reportPeriod: "2026-10", period: "2026-10", state: "closed", draft: false, csv: "synthetic report\n", entries: [
          { path: "2026-10/2026-10_reconciliation_datatalksclub.csv", kind: "report" },
          { path, kind: "invoice", documentId: "synthetic-doc" },
        ] },
      ]], async () => {
        await assert.rejects(commands.package({ ...args, _: ["2026-10"], out: directory, json: true }, {}), /Package manifest/);
      });
      assert.equal(await readFile(join(directory, "2026-10/2026-10_reconciliation_datatalksclub.csv"), "utf8").catch(() => null), null,
        "a bad later entry must be rejected before the earlier report is written");
    }
    assert.equal(await readFile(join(directory, "outside.txt"), "utf8").catch(() => null), null);
    assert.equal(await readFile(absoluteOutsidePath, "utf8").catch(() => null), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package rejects a symlinked directory inside the month before writing the report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-symlink-test-"));
  const outside = await mkdtemp(join(tmpdir(), "dataops-reconcile-outside-test-"));
  try {
    await mkdir(join(directory, "2026-10"), { recursive: true });
    try {
      await symlink(outside, join(directory, "2026-10/expenses"), "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return;
      throw error;
    }
    await withFakePortal([[
      "/reconcile/months/2026-10/package",
      { reportPeriod: "2026-10", period: "2026-10", state: "closed", draft: false, csv: "synthetic report\n", entries: [
        { path: "2026-10/2026-10_reconciliation_datatalksclub.csv", kind: "report" },
        { path: "2026-10/expenses/2026-10_vendor.pdf", kind: "invoice", documentId: "synthetic-doc" },
      ] },
    ]], async () => {
      await assert.rejects(commands.package({ ...args, _: ["2026-10"], out: directory, json: true }, {}), /symlink/);
    });
    assert.equal(await readFile(join(directory, "2026-10/2026-10_reconciliation_datatalksclub.csv"), "utf8").catch(() => null), null);
    assert.deepEqual(await (await import("node:fs/promises")).readdir(outside), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("package reports archive creation failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-test-"));
  await mkdir(join(directory, "datatalksclub-2026-10.zip"));
  try {
    await withFakePortal([[
      "/reconcile/months/2026-10/package",
      { reportPeriod: "2026-10", period: "2026-10", state: "closed", draft: false, csv: "date,status\n", entries: [
        { path: "2026-10/2026-10_reconciliation_datatalksclub.csv", kind: "report" },
      ] },
    ]], async () => {
      await assert.rejects(
        commands.package({ ...args, _: ["2026-10"], out: directory, json: true }, {}),
        /Could not create package archive/,
      );
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package keeps the previous archive when a manifest file cannot be downloaded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dataops-reconcile-prior-archive-test-"));
  const zipPath = join(directory, "datatalksclub-2026-10.zip");
  await writeFile(zipPath, "previous synthetic archive");
  try {
    await withFakePortal([[
      "/reconcile/months/2026-10/package",
      { reportPeriod: "2026-10", period: "2026-10", state: "closed", draft: false, csv: "synthetic report\n", entries: [
        { path: "2026-10/2026-10_reconciliation_datatalksclub.csv", kind: "report" },
        { path: "2026-10/statements/2026-10_finom.csv", kind: "statement", documentId: "synthetic-missing-document" },
      ] },
    ]], async () => {
      await assert.rejects(commands.package({ ...args, _: ["2026-10"], out: directory, json: true }, {}));
    });
    assert.equal(await readFile(zipPath, "utf8"), "previous synthetic archive");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reconcile matches prints matched, unmatched bank and invoices without a bank row", async () => {
  const payload = {
    period: "2026-10",
    counts: { matched: 1, autoMatched: 1, needsReview: 0, unmatchedBank: 1, invoicesWithoutBank: 1 },
    matched: [{ bankKey: "bk1", date: "2026-10-02", amount: "-48.60", currency: "EUR", counterparty: "Example Cloud", invoice: { transactionId: "t1", date: "2026-09-30", counterparty: "Example Cloud", amount: "-48.60", currency: "EUR", documents: 1 }, basis: "exact", confidence: "exact", auto: true, status: "matched" }],
    unmatchedBank: [{ bankKey: "bk2", date: "2026-10-09", amount: "-15.00", currency: "EUR", counterparty: "Unknown Shop", status: "no-invoice" }],
    invoicesWithoutBank: [{ transactionId: "t2", date: "2026-10-12", amount: "-20.00", currency: "EUR", counterparty: "Example Hosting", documents: 1, status: "payment-proof-missing" }],
  };
  await withFakePortal([["/reconcile/months/2026-10/matches", payload]], async (calls) => {
    const lines = [];
    const result = await matches({ ...args, json: false, period: "2026-10" }, { print: (line) => lines.push(line) });
    assert.equal(result.counts.matched, 1);
    const text = lines.join("\n");
    assert.match(text, /1 matched \(1 automatically, 0 to review\), 1 bank rows unmatched, 1 invoices without a bank row/);
    assert.match(text, /\[exact\/exact, auto\]/);
    assert.match(text, /Unknown Shop/);
    assert.match(text, /Example Hosting/);
    assert.match(calls[0].url, /\/api\/reconcile\/months\/2026-10\/matches$/);
  });
  await assert.rejects(() => matches({ ...args }, {}), /matches --period YYYY-MM/);
  assert.equal(typeof commands.matches, "function");
});


test("disposition sends explicit verified-unpaid/deferred evidence with exact source digest and month CAS version", async () => {
  await withFakePortal([["/api/reconcile/months/2031-07/invoice-disposition", { month: { version: 8 } }]], async (calls) => {
    const result = await commands.disposition({ _: ["ledger:invented-invoice"], period: "2031-07", kind: "deferred", reason: "Verified later settlement", evidence: "Invented receivables register", digest: "a".repeat(64), version: "7", targetPeriod: "2031-08", json: true }, {});
    assert.equal(result.month.version, 8);
    assert.deepEqual(JSON.parse(calls[0].body), { rowId: "ledger:invented-invoice", kind: "deferred", reason: "Verified later settlement", evidence: "Invented receivables register", rowDigest: "a".repeat(64), version: 7, targetPeriod: "2031-08" });
  });
  await assert.rejects(() => commands.disposition({ _: ["ledger:invented-invoice"], period: "2031-07", kind: "verified-unpaid", reason: "Absent evidence" }, {}), /--evidence/);
});


test("package requires an explicit month and refuses a different reportPeriod before any output", async () => {
  await assert.rejects(() => commands.package({ _: ["2031"] }, {}), /YYYY-MM/);
  await withFakePortal([["/reconcile/months/2031-07/package", { reportPeriod: "2031-08", period: "2031-08", state: "open", draft: true, entries: [], csv: "" }]], async () => {
    await assert.rejects(() => commands.package({ _: ["2031-07"], draft: true, json: true }, {}), /does not match selected report month 2031-07/);
  });
});

test("owner void is explicit, mutually exclusive with duplicates, and defaults to preview", async () => {
  const base = { ...args, _: ["row"], period: "2026-10", reason: "Owner exclusion", ownerDecision: true };
  await assert.rejects(() => voidLedger({ ...base, duplicateOf: "other" }, {}), /exactly one/);
  await assert.rejects(() => voidLedger({ ...base, reason: undefined }, {}), /reason/);
  await withFakePortal([["/reconcile/months/2026-10/void-ledger", request => {
    assert.deepEqual(JSON.parse(request.options.body), { transactionId: "row", ownerDecision: true, reason: base.reason, confirm: false });
    return { mode: "dry-run" };
  }]], async () => { await voidLedger(base, { print() {} }); });
});

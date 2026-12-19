import { after, before, describe, it } from "node:test";
import assert from "node:assert";
import { createHash } from "crypto";
import { Readable } from "stream";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaEvent } from "../src/types";
import { handler } from "../src/handler";
import { getClient } from "../src/db/client";
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTables } from "../scripts/local-dynamodb";
import { TABLE_BOOKKEEPING } from "../scripts/local-dynamodb";
import { setBookkeepingArchiveUploaderForTests, setBookkeepingStorageForTests } from "../src/routes/bookkeepingShared";
import { putBookkeepingItem } from "../src/db/bookkeeping";

const invoke = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, queryStringParameters?: LambdaEvent["queryStringParameters"]) =>
  handler({ httpMethod: method, path, headers, queryStringParameters, body: body === undefined ? null : JSON.stringify(body) }, {});
const pdf = Buffer.from("%PDF-atomic-api-synthetic");
const sha256 = createHash("sha256").update(pdf).digest("hex");

describe("atomic bookkeeping document API", () => {
  let client: DynamoDBDocumentClient;
  const deletedVersions: string[] = [];
  const signedInputs: Record<string, unknown>[] = [];
  const signingOptions: Parameters<typeof getSignedUrl>[2][] = [];
  let verifiedDocumentId = "";
  let objectBytes = pdf;
  const headFailures = new Map<string, Error>();
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    Object.assign(process.env, {
      SKIP_AUTH: "true",
      BOOKKEEPING_DOCUMENTS_BUCKET: "synthetic-versioned-bucket",
      BOOKKEEPING_DOCUMENTS_KMS_KEY: "synthetic-kms-key",
      BOOKKEEPING_UPLOAD_URL_SECONDS: "-1",
    });
    setBookkeepingStorageForTests(
      {
        send: async (command: any) => {
          const name = command.constructor.name;
          if (name === "GetObjectCommand") return { Body: Readable.from(objectBytes), VersionId: "version-1" };
          if (name === "HeadObjectCommand") {
            const error = headFailures.get(command.input.Key);
            if (error) throw error;
            return { ContentLength: objectBytes.length, ContentType: "application/pdf", VersionId: "version-1" };
          }
          if (name === "DeleteObjectCommand") {
            deletedVersions.push(command.input.VersionId);
            return {};
          }
          return {};
        },
      } as any,
      async (_client, command: any, options) => {
        signedInputs.push(command.input);
        signingOptions.push(options);
        return "https://upload.invalid/signed";
      },
    );
  });
  after(async () => {
    await stopLocal();
    process.env.SKIP_AUTH = "true";
  });

  it("allows one concurrent hash owner and makes completion retry idempotent", async () => {
    const request = (requestId: string) =>
      invoke("POST", "/api/bookkeeping/documents/prepare", {
        sha256,
        byteSize: pdf.length,
        documentType: "receipt",
        idempotencyKey: `${requestId}-owner`,
        sourceRef: `${requestId}-source`,
      });
    const prepared = await Promise.all([request("concurrent-a"), request("concurrent-b")]);
    assert.deepEqual(prepared.map((response) => response.statusCode).sort(), [201, 409]);
    assert.equal(signedInputs.at(-1)?.IfNoneMatch, "*");
    const winner = prepared.find((response) => response.statusCode === 201)!;
    const body = JSON.parse(winner.body);
    const options = signingOptions.at(-1)!;
    assert.ok(options.unhoistableHeaders?.has("x-amz-checksum-sha256"));
    const signingClient = new S3Client({ region: "eu-west-1", credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" } });
    try {
      const url = new URL(await getSignedUrl(signingClient, new PutObjectCommand(signedInputs.at(-1) as any), { ...options, expiresIn: 300 }));
      assert.ok(url.searchParams.get("X-Amz-SignedHeaders")?.split(";").includes("x-amz-checksum-sha256"));
      assert.equal(url.searchParams.has("x-amz-checksum-sha256"), false);
      assert.equal(body.uploadHeaders["x-amz-checksum-sha256"], Buffer.from(sha256, "hex").toString("base64"));
    } finally { signingClient.destroy(); }
    const requestId = prepared[0] === winner ? "concurrent-a" : "concurrent-b";
    const ownership = { idempotencyKey: `${requestId}-owner` };
    const completed = await Promise.all([
      invoke("POST", `/api/bookkeeping/documents/${body.document.id}/complete`, ownership),
      invoke("POST", `/api/bookkeeping/documents/${body.document.id}/complete`, ownership),
    ]);
    assert.ok(completed.every((response) => response.statusCode === 200));
    assert.deepEqual(completed.map((response) => JSON.parse(response.body).outcome).sort(), ["created", "existing"]);
    const duplicate = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256,
      byteSize: pdf.length,
      documentType: "receipt",
      idempotencyKey: "post-completion-duplicate",
      sourceRef: "post-completion-duplicate",
    });
    const duplicateBody = JSON.parse(duplicate.body);
    assert.equal(duplicateBody.outcome, "existing");
    verifiedDocumentId = duplicateBody.document.id;
    assert.equal((await invoke("GET", `/api/bookkeeping/documents/${body.document.id}/download`)).statusCode, 200);
    assert.match(String(signedInputs.at(-1)?.Key), /^documents\//);
  });

  it("accepts text/csv bank statement uploads, still refuses XLSX, and keeps the declared-type check at completion", async () => {
    const refused = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256,
      byteSize: pdf.length,
      documentType: "bank-statement",
      accountId: "revolut",
      statementMonth: "2026-10",
      idempotencyKey: "statement-xlsx-refused-owner",
      sourceRef: "statement-xlsx-refused-source",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    assert.equal(refused.statusCode, 400);
    assert.match(JSON.parse(refused.body).error, /bank statement uploads accept PDF or CSV files only/i);

    const csv = Buffer.from("Completed date,Counterparty name,Reference,Amount,Balance\n01.10.2026 08:00:00,Sponsor One,202610/01,10.00,110.00\n");
    objectBytes = csv;
    const uploaded = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256: createHash("sha256").update(csv).digest("hex"),
      byteSize: csv.length,
      documentType: "bank-statement",
      accountId: "finom",
      statementMonth: "2026-10",
      originalFilename: "finom-statement.csv",
      idempotencyKey: "statement-csv-owner",
      sourceRef: "statement-csv-source",
      contentType: "text/csv",
    });
    assert.equal(uploaded.statusCode, 201, uploaded.body);
    const document = JSON.parse(uploaded.body).document;
    const completed = await invoke("POST", `/api/bookkeeping/documents/${document.id}/complete`, {
      idempotencyKey: "statement-csv-owner",
    });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(JSON.parse(completed.body).outcome, "created");

    const mismatchedBytes = Buffer.from("Date,Description,Amount\n2026-10-01,Transfer,1.00\n");
    objectBytes = mismatchedBytes;
    const mismatched = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256: createHash("sha256").update(mismatchedBytes).digest("hex"),
      byteSize: mismatchedBytes.length,
      documentType: "bank-statement",
      accountId: "revolut",
      statementMonth: "2026-10",
      idempotencyKey: "statement-pdf-only-body-owner",
      sourceRef: "statement-pdf-only-body-source",
    });
    const mismatchDocument = JSON.parse(mismatched.body).document;
    const completedCsvAsPdf = await invoke("POST", `/api/bookkeeping/documents/${mismatchDocument.id}/complete`, {
      idempotencyKey: "statement-pdf-only-body-owner",
    });
    assert.equal(completedCsvAsPdf.statusCode, 400);
    assert.match(JSON.parse(completedCsvAsPdf.body).error, /bank statement uploads accept PDF or CSV files only/i);
    assert.equal(deletedVersions.at(-1), "version-1");
    objectBytes = pdf;
  });

  it("stores a path-free original filename for upload diagnostics", async () => {
    const bytes = Buffer.from("%PDF-filename-diagnostic");
    const prepared = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteSize: bytes.length,
      documentType: "bank-statement",
      accountId: "finom",
      statementMonth: "2026-10",
      originalFilename: "C:\\bookkeeping\\finom-main.pdf",
      idempotencyKey: "finom-filename-diagnostic",
      sourceRef: "finom-filename-diagnostic",
      contentType: "application/pdf",
    });
    assert.equal(prepared.statusCode, 201);
    assert.equal(JSON.parse(prepared.body).document.originalFilename, "finom-main.pdf");
  });

  it("creates exactly one link under concurrent tuple requests", async () => {
    const documentId = verifiedDocumentId;
    const transaction = JSON.parse((await invoke("POST", "/api/bookkeeping/transactions", {
      transactionDate: "2026-07-01", counterparty: "Synthetic", description: "Concurrent link", amount: "1.00", currency: "EUR",
    })).body);
    const body = { documentId, transactionId: transaction.id, coverageType: "evidence" };
    const responses = await Promise.all([
      invoke("POST", "/api/bookkeeping/links", body),
      invoke("POST", "/api/bookkeeping/links", body),
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 201]);
    const payloads = responses.map((response) => JSON.parse(response.body));
    assert.deepEqual(payloads.map((item) => item.outcome).sort(), ["created", "existing"]);
    assert.equal(new Set(payloads.map((item) => item.link.id)).size, 1);
    const links = JSON.parse((await invoke("GET", "/api/bookkeeping/links")).body).items;
    assert.ok(links.some((item: Record<string, unknown>) => item.id === payloads[0].link.id));
  });

  it("deletes the exact bad object version and releases a failed claim", async () => {
    const expected = Buffer.from("%PDF-expected-different");
    const expectedHash = createHash("sha256").update(expected).digest("hex");
    objectBytes = Buffer.from("%PDF-invalid-upload-value");
    const ownership = { idempotencyKey: "invalid-owner" };
    const prepared = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256: expectedHash,
      byteSize: objectBytes.length,
      documentType: "invoice",
      ...ownership,
      sourceRef: "invalid-source",
    });
    const document = JSON.parse(prepared.body).document;
    const completed = await invoke("POST", `/api/bookkeeping/documents/${document.id}/complete`, ownership);
    assert.equal(completed.statusCode, 400);
    assert.equal(deletedVersions.at(-1), "version-1");
    const retry = await invoke("POST", "/api/bookkeeping/documents/prepare", {
      sha256: expectedHash,
      byteSize: objectBytes.length,
      documentType: "invoice",
      ...ownership,
      sourceRef: "invalid-source-retry",
    });
    assert.equal(retry.statusCode, 201);
    const retryDocument = JSON.parse(retry.body).document;
    assert.equal((await invoke("POST", `/api/bookkeeping/documents/${retryDocument.id}/cancel`)).statusCode, 200);
    objectBytes = pdf;
  });

  it("defers invalid cleanup until signer expiry then lets the same owner recover", async () => {
    process.env.BOOKKEEPING_UPLOAD_URL_SECONDS = "60";
    const expected = Buffer.from("%PDF-deferred-A");
    objectBytes = Buffer.from("%PDF-deferred-B");
    const hash = createHash("sha256").update(expected).digest("hex");
    const ownership = { idempotencyKey: "deferred-owner" };
    const request = { sha256: hash, byteSize: expected.length, documentType: "receipt", ...ownership, sourceRef: "deferred-source" };
    const prepared = JSON.parse((await invoke("POST", "/api/bookkeeping/documents/prepare", request)).body);
    assert.equal((await invoke("POST", `/api/bookkeeping/documents/${prepared.document.id}/complete`, ownership)).statusCode, 409);
    const documents = JSON.parse((await invoke("GET", "/api/bookkeeping/documents")).body).items;
    assert.equal(documents.find((item: Record<string, unknown>) => item.id === prepared.document.id).status, "cleanup-required");
    await client.send(new UpdateCommand({
      TableName: TABLE_BOOKKEEPING,
      Key: { PK: `DOCUMENT#${prepared.document.id}`, SK: `DOCUMENT#${prepared.document.id}` },
      UpdateExpression: "SET uploadAuthorizationExpiresAt = :past",
      ExpressionAttributeValues: { ":past": new Date(Date.now() - 1000).toISOString() },
    }));
    objectBytes = expected;
    process.env.BOOKKEEPING_UPLOAD_URL_SECONDS = "-1";
    const recovered = await invoke("POST", "/api/bookkeeping/documents/prepare", request);
    assert.equal(recovered.statusCode, 201);
  });

  for (const recovery of ["automatic retry", "operator cancellation"]) {
    it(`allows an interrupted sponsor invoice upload to be retried after ${recovery}`, async (t) => {
      const bytes = Buffer.from(`%PDF-interrupted-${recovery}`);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const sourceRef = `sponsor-deal:synthetic-${recovery.replaceAll(" ", "-")}`;
      const ownership = { idempotencyKey: `sponsor-invoice-${hash}` };
      const body = { sha256: hash, byteSize: bytes.length, documentType: "invoice", sourceRef, ...ownership };
      const documents = "/api/bookkeeping/documents";
      const prepare = () => invoke("POST", `${documents}/prepare`, body);
      const list = async () => JSON.parse((await invoke("GET", `${documents}/pending`, undefined, {}, { sourceRef })).body).items;
      process.env.BOOKKEEPING_UPLOAD_URL_SECONDS = "60";
      t.after(() => {
        process.env.BOOKKEEPING_UPLOAD_URL_SECONDS = "-1";
        objectBytes = pdf;
      });
      const first = await prepare();
      assert.equal(first.statusCode, 201, first.body);
      const { id } = JSON.parse(first.body).document;
      const key = `documents/${id}`;
      const cancel = () => invoke("POST", `${documents}/${id}/cancel`);
      const [pending] = await list();
      assert.equal(pending.id, id);
      assert.equal(pending.status, "pending");
      assert.equal(pending.canCancel, false);
      assert.equal(pending.creatorIdempotencyKey, undefined);
      assert.equal(pending.s3Key, undefined);
      assert.equal((await cancel()).statusCode, 409);

      // No PUT took place. Advance both leases in DynamoDB without sleeping.
      await client.send(new UpdateCommand({
        TableName: TABLE_BOOKKEEPING,
        Key: { PK: `DOCUMENT#${id}`, SK: `DOCUMENT#${id}` },
        UpdateExpression: "SET uploadAuthorizationExpiresAt = :past, prepareExpiresAt = :past",
        ExpressionAttributeValues: { ":past": new Date(Date.now() - 1000).toISOString() },
      }));
      const versionDeletes = deletedVersions.length;
      t.after(() => headFailures.delete(key));
      if (recovery === "operator cancellation") {
        const denied = Object.assign(new Error("synthetic S3 access denied"), { $metadata: { httpStatusCode: 403 } });
        headFailures.set(key, denied);
        const log = t.mock.method(console, "error", () => {});
        assert.equal((await prepare()).statusCode, 409);
        assert.equal((await prepare()).statusCode, 503);
        assert.ok(log.mock.calls.some(({ arguments: args }) =>
          args[1]?.documentId === id && args[1]?.step === "headDocumentObject" && args[2] === denied));
        assert.deepEqual((await list()).map((item: any) => [item.id, item.status, item.canCancel]),
          [[id, "cleanup-required", true]]);
        log.mock.restore();
      }

      headFailures.set(key, Object.assign(new Error("synthetic missing object"), { $metadata: { httpStatusCode: 404 } }));
      if (recovery === "operator cancellation") {
        assert.deepEqual(JSON.parse((await cancel()).body), { outcome: "cancelled" });
        assert.deepEqual(JSON.parse((await cancel()).body), { outcome: "absent" });
      }
      const retry = await prepare();
      assert.equal(retry.statusCode, 201, retry.body);
      const replacementId = JSON.parse(retry.body).document.id;
      assert.notEqual(replacementId, id);
      assert.equal(deletedVersions.length, versionDeletes, "an interrupted upload has no object version to delete");

      // Simulate the new PUT succeeding and complete the invoice through the normal route.
      objectBytes = bytes;
      const complete = await invoke("POST", `${documents}/${replacementId}/complete`, ownership);
      assert.equal(complete.statusCode, 200, complete.body);
      assert.equal(JSON.parse(complete.body).document.status, "active");
      assert.deepEqual(await list(), []);
      assert.equal((await invoke("POST", `${documents}/${replacementId}/cancel`)).statusCode, 409);
    });
  }

  it("rejects all unauthorized probes with the same generic response", async () => {
    process.env.SKIP_AUTH = "false";
    try {
      const routes: Array<[string, string, unknown?]> = [
        ["POST", "/api/bookkeeping/documents/prepare", {}],
        ["POST", "/api/bookkeeping/documents/nonexistent/complete", {}],
        ["POST", "/api/bookkeeping/documents/nonexistent/cancel", {}],
        ["GET", "/api/bookkeeping/documents"],
        ["GET", "/api/bookkeeping/documents/pending"],
      ];
      const credentialHeaders = [
        {},
        { authorization: "Basic c3ludGhldGljOnNlY3JldA==" },
        { authorization: "Bearer eyJheader.payload.signature" },
        { "x-user-id": "fabricated-operator", "x-portal-auth": "true" },
      ];
      const probes = await Promise.all(
        credentialHeaders.flatMap((headers) => routes.map(([method, route, body]) => invoke(method, route, body, headers))),
      );
      assert.ok(probes.every((response) => response.statusCode === 401 && response.body === '{"error":"Unauthorized"}'));
    } finally {
      process.env.SKIP_AUTH = "true";
    }
  });

  it("retains cleanup-required state and never plain-deletes an unversioned archive", async () => {
    const report = (await putBookkeepingItem(client, "report", { month: "2026-11", status: "ready", transactionIds: [], documentIds: [] }, "synthetic-unversioned-report")).item;
    let deletes = 0;
    setBookkeepingArchiveUploaderForTests(async () => undefined);
    setBookkeepingStorageForTests(
      { send: async (command: any) => {
        if (command.constructor.name === "HeadObjectCommand") return {};
        if (command.constructor.name === "DeleteObjectCommand") deletes += 1;
        return {};
      } } as any,
      async () => "https://synthetic.invalid/signed",
    );
    const response = await invoke("POST", `/api/bookkeeping/reports/${report.id}/archive`);
    assert.equal(response.statusCode, 500);
    assert.equal(deletes, 0);
    const reports = JSON.parse((await invoke("GET", "/api/bookkeeping/reports")).body).items;
    assert.equal(reports.find((item: any) => item.id === report.id).status, "ready");
  });

});

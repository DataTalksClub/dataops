// Hands a PDF in to Bookkeeping: the file is declared, uploaded to its own
// address and verified, then (for evidence) linked to the transaction it
// belongs to. A bank statement is read and its lines reviewed before it
// replaces an earlier one.
import { openBookkeepingDialog } from "./bookkeeping-dialogs.js";
import { importStatementWithReview, confirmStatementReplacement } from "./bookkeeping-statement-import.js";

export function createPdfUpload({ api, request, workApiUrl }) {
  /** Uploads `file` and answers the outcome ("existing" for a file already held) with the stored document. */
  return async function uploadPdf({ file, documentType, transactionId, accountId, statementMonth }) {
    const bytes = await file.arrayBuffer(),
      sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join(""),
      ownership = { idempotencyKey: crypto.randomUUID() };
    const prepared = await api("/documents/prepare", {
      method: "POST",
      body: JSON.stringify({
        sha256,
        byteSize: file.size,
        documentType,
        originalFilename: file.name,
        ...ownership,
        sourceRef: `portal-${sha256.slice(0, 24)}`,
        accountId,
        statementMonth,
      }),
    });
    let completed = prepared;
    if (prepared.outcome !== "existing") {
      const uploaded = await fetch(prepared.uploadUrl, {
        method: "PUT",
        headers: prepared.uploadHeaders || { "content-type": "application/pdf" },
        body: file,
      });
      if (!uploaded.ok) throw new Error("Upload failed");
      completed = await api(`/documents/${prepared.document.id}/complete`, {
        method: "POST",
        body: JSON.stringify(ownership),
      });
    }
    if (documentType === "bank-statement") {
      const imported = await importStatementWithReview(completed.document.id, { period: statementMonth, request, workApiUrl,
        confirmReplacement: (preview) => confirmStatementReplacement(preview, { document, openDialog: openBookkeepingDialog }) });
      if (!imported.committed) return { outcome: "statement-kept", document: completed.document };
    }
    if (transactionId)
      await api("/links", {
        method: "POST",
        body: JSON.stringify({
          documentId: completed.document.id,
          transactionId,
          coverageType: "evidence",
        }),
      });
    return { outcome: prepared.outcome, document: completed.document };
  };
}

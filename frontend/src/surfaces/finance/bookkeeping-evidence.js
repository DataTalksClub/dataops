import { INVOICE_SOURCE_PREFIX } from "./bookkeeping-ledger.js";

export function openPrivateDownload(url) {
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener";
  link.click();
}

// Open the tab directly from the click, before a signed URL is available.
async function openEvidence(loadUrl) {
  const tab = globalThis.open?.("", "_blank");
  try {
    const url = await loadUrl();
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else openPrivateDownload(url);
  } catch (error) {
    tab?.close?.();
    throw error;
  }
}

export function createBookkeepingEvidence({ api, request, workApiUrl }) {
  async function documentUrl(id) {
    const result = await api(`/documents/${encodeURIComponent(id)}/download?disposition=inline`);
    return result.downloadUrl;
  }

  function viewDocument(id) {
    return openEvidence(async () => {
      if (String(id).startsWith(INVOICE_SOURCE_PREFIX)) {
        const result = await api(`/invoices/${encodeURIComponent(String(id).slice(INVOICE_SOURCE_PREFIX.length))}/document`);
        return result.url;
      }
      return documentUrl(id);
    });
  }

  function viewBankStatement(id) {
    return openEvidence(async () => {
      const { statement } = await request(workApiUrl(`/api/reconcile/statements/${encodeURIComponent(id)}`));
      if (statement?.documentId) return documentUrl(statement.documentId);
      if (statement?.artifactId) {
        const result = await request(workApiUrl(`/api/artifacts/${encodeURIComponent(statement.artifactId)}/download`));
        return result.downloadUrl;
      }
      throw new Error("The statement has no source file.");
    });
  }

  return { viewDocument, viewBankStatement };
}

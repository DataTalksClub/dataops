import { createBookkeepingSurface } from "./bookkeeping.js";
import { observeBookkeepingWrites } from "./bookkeeping-data.js";
import { statementLineOf, transactionIdOf, transactionPath } from "./bookkeeping-paths.js";
import { mountStatementLinePage } from "./bookkeeping-statement-line.js";
import { mountTransactionPage } from "./bookkeeping-transaction-page.js";
import { createFinanceOverviewSurface } from "./overview.js";
import { createInventorySurface } from "./inventory.js";
import { invoiceIdOf } from "./invoice-record.js";
import { mountInvoicePage } from "./invoices.js";
import { createSponsorCrmSurface } from "./sponsors.js";
import { mountTuitionAgreementPage, tuitionAgreementIdOf } from "./tuition-record.js";
import "./bookkeeping-statement.js";

export { bindBookkeepingData, forgetBookkeepingData } from "./bookkeeping-data.js";

export function createFinanceSurface(rawContext) {
  // Every finance page's writes are noted by the Bookkeeping page's memory.
  const context = { ...rawContext, request: observeBookkeepingWrites(rawContext.request) };
  const bookkeeping = createBookkeepingSurface(context);
  const inventory = createInventorySurface(context);
  const sponsors = createSponsorCrmSurface(context);
  const overview = createFinanceOverviewSurface(context);
  // A record of the bookkeeping area is a page of its own: it reads only
  // itself, never the ledger.
  const openPage = (className, mount) => {
    const page = document.createElement("section");
    page.className = className;
    context.documentList.replaceChildren(page);
    return mount(page);
  };

  return {
    canLeaveFinanceSurface: sponsors.canLeaveFinanceSurface,
    // Everything a row of the transaction table opens (a posted transaction,
    // a forwarded invoice, a statement line) is the same kind of page.
    renderBookkeepingSurface: () => {
      const locationRef = context.locationRef || globalThis.location;
      const pathname = locationRef?.pathname;
      const transactionId = transactionIdOf(pathname);
      if (transactionId) return openPage("bk-record-surface", (page) => mountTransactionPage(page, context, transactionId));
      const invoiceId = invoiceIdOf(pathname);
      if (invoiceId) return openPage("bk-record-surface", (page) => mountInvoicePage(page, context, invoiceId));
      const line = statementLineOf(pathname);
      if (line) return openPage("bk-record-surface", (page) => mountStatementLinePage(page, context, line));
      const agreementId = tuitionAgreementIdOf(pathname);
      if (agreementId) return openPage("tuition-surface", (page) => mountTuitionAgreementPage(page, context, agreementId));
      return bookkeeping.renderBookkeepingSurface();
    },
    renderFinanceOverviewSurface: overview.renderFinanceOverviewSurface,
    renderInventorySurface: inventory.renderInventorySurface,
    renderSponsorCrmSurface: sponsors.renderSponsorCrmSurface,
  };
}

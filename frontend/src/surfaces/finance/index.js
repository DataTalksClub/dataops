import { createBookkeepingSurface } from "./bookkeeping.js";
import { createFinanceOverviewSurface } from "./overview.js";
import { createInventorySurface } from "./inventory.js";
import { createSponsorCrmSurface } from "./sponsors.js";
import { mountTuitionAgreementPage, tuitionAgreementIdOf } from "./tuition-record.js";
import "./bookkeeping-statement.js";
import "./bookkeeping-transaction-dialog.js";
import "./bookkeeping-transaction-modal.js";

export function createFinanceSurface(context) {
  const bookkeeping = createBookkeepingSurface(context);
  const inventory = createInventorySurface(context);
  const sponsors = createSponsorCrmSurface(context);
  const overview = createFinanceOverviewSurface(context);

  return {
    canLeaveFinanceSurface: sponsors.canLeaveFinanceSurface,
    // A tuition agreement is a page of its own inside the bookkeeping area:
    // it reads only its record, never the ledger.
    renderBookkeepingSurface: () => {
      const locationRef = context.locationRef || globalThis.location;
      const agreementId = tuitionAgreementIdOf(locationRef?.pathname);
      if (!agreementId) return bookkeeping.renderBookkeepingSurface();
      const page = document.createElement("section");
      page.className = "tuition-surface";
      context.documentList.replaceChildren(page);
      return mountTuitionAgreementPage(page, context, agreementId);
    },
    renderFinanceOverviewSurface: overview.renderFinanceOverviewSurface,
    renderInventorySurface: inventory.renderInventorySurface,
    renderSponsorCrmSurface: sponsors.renderSponsorCrmSurface,
  };
}

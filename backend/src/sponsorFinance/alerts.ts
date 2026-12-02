import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { berlinDate } from './core';
import { financeEnabled, getFinanceState, projectFinance } from './repository';
import { deliveredOn } from './context';
import { chaseDates } from './chase';
import { ensurePaymentFollowUpTask, paymentTasksByDeal, type OverdueInvoice } from './overdueTasks';
import { loadAssignmentPolicy } from '../db/workspaceSettings';
import { sweepInvoiceTasks } from './invoiceTask';
import { listCrmItems } from '../db/sponsorCrm';

export async function evaluateSponsorFinanceAlerts(
  client: DynamoDBDocumentClient,
  today = berlinDate(),
): Promise<{
  paymentTasksCreated: number; paymentTasksReopened: number;
  invoiceTasksCreated: number; invoiceTasksAdopted: number; invoiceTasksResolved: number; invoiceTaskFailures: number;
}> {
  if (!financeEnabled()) {
    return { paymentTasksCreated: 0, paymentTasksReopened: 0, invoiceTasksCreated: 0, invoiceTasksAdopted: 0, invoiceTasksResolved: 0, invoiceTaskFailures: 0 };
  }
  const [deals, deliverables, organizations] = await Promise.all([
    listCrmItems(client, 'DEAL#'),
    listCrmItems(client, 'DELIVERABLE#'),
    listCrmItems(client, 'ORGANIZATION#'),
  ]);
  const orgNames = new Map<string, string>(
    organizations.map((org) => [String(org.id), String(org.displayName || org.name || 'Sponsor')]),
  );
  const overdueInvoices: OverdueInvoice[] = [];
  const chased = await chaseDates(client);
  for (const deal of deals) {
    if (deal.archivedAt || deal.active !== true || deal.status === 'lost') {
      const state = await getFinanceState(client, String(deal.id));
      if (!state?.issuedOn || state.voidedAt) continue;
    }
    const delivered = deliveredOn(deliverables.filter((item) => item.dealId === deal.id));
    const projection = await projectFinance(client, String(deal.id), 'operator', {
      today, dealStatus: String(deal.status), ...(delivered ? { deliveredOn: delivered } : {}),
      ...(chased.has(String(deal.id)) ? { chasedOn: chased.get(String(deal.id)) } : {}),
    });
    if (!projection.classified && (deal.status === 'agreed' || delivered)) continue;
    const finance = projection.finance;
    if (!finance || finance.invoiceRequirement !== 'required' || finance.voidedAt) continue;
    if (
      finance.dueOn
      && finance.dueOn < today
      && ['unpaid', 'partially-paid'].includes(projection.paymentState)
    ) {
      overdueInvoices.push({
        dealId: String(deal.id),
        organizationName: String(orgNames.get(String(deal.organizationId)) || deal.title || 'Sponsor'),
        ...(typeof deal.title === 'string' && deal.title ? { dealTitle: deal.title } : {}),
        ...(finance.invoiceNumber ? { invoiceNumber: finance.invoiceNumber } : {}),
        ...(finance.amountDue ? { amountDue: finance.amountDue } : {}),
        ...(finance.currency ? { currency: finance.currency } : {}),
        dueOn: finance.dueOn,
        ...(projection.outstanding !== undefined ? { outstanding: projection.outstanding } : {}),
        ...(projection.daysOverdue !== undefined ? { daysOverdue: projection.daysOverdue } : {}),
      });
    }
  }
  const paymentTasks = overdueInvoices.length ? await paymentTasksByDeal(client) : new Map();
  const assignee = overdueInvoices.length ? (await loadAssignmentPolicy(client, [])).defaultAssigneeId : null;
  let paymentTasksCreated = 0, paymentTasksReopened = 0;
  for (const invoice of overdueInvoices) {
    const outcome = await ensurePaymentFollowUpTask(client, paymentTasks.get(invoice.dealId) || [], { ...invoice, assigneeId: assignee }, today);
    if (outcome === 'created') paymentTasksCreated++;
    if (outcome === 'reopened') paymentTasksReopened++;
  }
  const invoiceTasks = await sweepInvoiceTasks(client, { deals, deliverables, chased, today });
  return { paymentTasksCreated, paymentTasksReopened, ...invoiceTasks };
}

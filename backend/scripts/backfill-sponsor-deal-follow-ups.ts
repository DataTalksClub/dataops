/**
 * One-off sponsor CRM backfill. Run after verifying the production backup and isolated restore.
 * Without --apply, prints planned work without changing any tables.
 *
 * npx tsx backend/scripts/backfill-sponsor-deal-follow-ups.ts [--apply] [--deal ID ...]
 */
import { parseArgs } from 'node:util';
import { getClient } from '../src/db/client';
import { getCrmRecord, listCrmRecords, updateDeliverableAtomic } from '../src/db/sponsorCrm';
import { getTaskConsistent } from '../src/db/tasks';
import { getCardConsistent } from '../src/db/cards';
import { getCardDocument } from '../src/db/cardDocuments';
import { canonicalDealStatus } from '../src/sponsorCrm/model';
import { draftDocumentId, isSocialDeliverable, planDeliverableFollowUp } from '../src/sponsorCrm/dealFollowUps';
import { readDealFinanceWorkflow, reconcileDealFinanceFollowUps } from '../src/sponsorFinance/dealFollowUps';

const ACTOR = 'system:sponsor-follow-up-backfill';

async function main() {
  const { values } = parseArgs({
    options: { apply: { type: 'boolean', default: false }, deal: { type: 'string', multiple: true } },
  });
  const apply = values.apply;
  const client = await getClient();
  const ids = [...new Set(values.deal || [])];
  const [deals, deliverables] = await Promise.all([
    ids.length ? Promise.all(ids.map((id) => getCrmRecord(client, 'deal', id))) : listCrmRecords(client, 'deal'),
    listCrmRecords(client, 'deliverable'),
  ]);
  const eligible = deals.flatMap((deal) => deal && canonicalDealStatus(deal.status) === 'agreed' && !deal.archivedAt && deal.active !== false ? [deal] : []);
  if (ids.length && eligible.length !== ids.length) throw new Error('Every selected deal must be active and agreed');
  const byDeal = new Map<unknown, typeof deliverables>();
  for (const item of deliverables) {
    const group = byDeal.get(item.dealId) || [];
    group.push(item);
    byDeal.set(item.dealId, group);
  }

  for (const summary of eligible) {
    const deal = await getCrmRecord(client, 'deal', summary.id);
    if (!deal || deal.archivedAt || deal.active === false || canonicalDealStatus(deal.status) !== 'agreed') continue;
    const financeWrites = await reconcileDealFinanceFollowUps(client, deal, { actorId: ACTOR, apply });
    const children = [];
    for (const candidate of byDeal.get(deal.id) || []) {
      const current = await getCrmRecord(client, 'deliverable', candidate.id);
      if (!current || current.dealId !== deal.id || current.archivedAt || current.withdrawnAt || current.active === false) continue;
      const plan = await planDeliverableFollowUp(client, current, { actorId: ACTOR, apply: false });
      const changed = Boolean(plan.items.length || (plan.cardId && plan.cardId !== current.cardId));
      if (!apply) {
        children.push({ deliverableId: current.id, taskId: plan.taskId, cardId: plan.cardId, changed });
        continue;
      }
      const updated = changed ? await updateDeliverableAtomic(client, current, {}, ACTOR) : current;
      const task = await getTaskConsistent(client, plan.taskId);
      const cardId = String(updated.cardId || '');
      if (!task || (isSocialDeliverable(updated)
          && (!await getCardConsistent(client, cardId) || !await getCardDocument(client, draftDocumentId(updated.id, cardId))))) {
        throw new Error(`Could not verify deliverable follow-up ${updated.id}`);
      }
      children.push({ deliverableId: updated.id, taskId: task.id, status: task.status, date: task.date, cardId: cardId || undefined });
    }
    const taskIds = apply ? (await readDealFinanceWorkflow(client, deal.id))?.followUpTaskIds : undefined;
    const taskEvidence = taskIds && await Promise.all(Object.entries(taskIds).map(async ([step, id]) => {
      const task = await getTaskConsistent(client, id);
      if (!task) throw new Error(`Could not verify ${step} task for deal ${deal.id}`);
      return { step, id, status: task.status, date: task.date };
    }));
    if (apply && taskEvidence?.length !== 5) throw new Error(`Could not verify all five finance tasks for deal ${deal.id}`);
    console.log(JSON.stringify({ dealId: deal.id, financeWrites, tasks: taskEvidence, deliverables: children }));
  }
  console.log(JSON.stringify({ mode: apply ? 'applied-and-verified' : 'dry-run', deals: eligible.length }));
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});

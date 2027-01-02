import { BatchGetCommand, GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { listCrmRecords, listCrmItems } from '../db/sponsorCrm';
import { TABLE_BOOKKEEPING, TABLE_SPONSOR_CRM } from '../db/tableNames';
import type { Task } from '../types';
import { berlinDate, displayMoney, financeKey, paymentAmountInInvoiceCurrency, scaledMoney, sourceKey } from './core';
import { settlementBalance, type SettlementAdjustment } from './settlementAdjustment';
import { financeEnabled } from './repository';
import { deliveredOn } from './context';
import { chaseDates, dealChaseDates } from './chase';
import { daysBetween, deriveFollowUp, deriveStates, followUpUrgency } from './followUp';
import type { FinanceState, FollowUp, InvoiceState, PaymentState, RecordedPayment, TimingState, WaitingOn } from './types';

export type LedgerRow = {
  dealId: string;
  organizationId: string;
  organizationName: string;
  dealTitle?: string;
  dealStatus: string;
  productKind?: string;
  amountDue?: string;
  currency?: string;
  invoiceState: InvoiceState;
  paymentState: PaymentState;
  timingState: TimingState;
  invoiceNumber?: string;
  issuedOn?: string;
  sentOn?: string;
  dueOn?: string;
  daysOverdue?: number;
  paid?: string;
  adjusted?: string;
  settlementAdjustment?: SettlementAdjustment;
  outstanding?: string;
  lastPaymentOn?: string;
  /** Payments recorded before their bookkeeping row existed; a row that arrives confirms one. */
  recordedPayments?: Array<{ id: string; amount: string; receivedOn: string }>;
  deliveredOn?: string;
  nextDeliverableOn?: string;
  waitingOn?: WaitingOn;
  followUp: FollowUp;
};

export type ForecastBucket = { bucket: string; currency: string; amount: string; dealIds: string[] };

export type FinanceLedger = {
  asOf: string;
  rows: LedgerRow[];
  followUps: LedgerRow[];
  totals: Array<{ currency: string; outstanding: string; overdue: string; notInvoiced: string; paidThisYear: string }>;
  forecast: ForecastBucket[];
};

const FOLLOW_UP_CODES = new Set<FollowUp['code']>(['reconcile', 'unblock', 'payment-follow-up', 'send-invoice', 'classify']);

async function ledgerSources(client: DynamoDBDocumentClient, ids: string[]) {
  const found = new Map<string, Record<string, unknown>>();
  for (let index = 0; index < ids.length; index += 100) {
    let keys = ids.slice(index, index + 100).map((id) => ({ PK: sourceKey('transaction', id), SK: sourceKey('transaction', id) }));
    for (let attempt = 0; keys.length && attempt < 5; attempt++) {
      const result = await client.send(new BatchGetCommand({ RequestItems: { [TABLE_BOOKKEEPING]: { Keys: keys } } }));
      for (const item of (result.Responses?.[TABLE_BOOKKEEPING] || []) as Record<string, unknown>[]) found.set(String(item.id), item);
      keys = (result.UnprocessedKeys?.[TABLE_BOOKKEEPING]?.Keys || []) as typeof keys;
    }
    if (keys.length) throw Object.assign(new Error('Finance data is temporarily unavailable; retry'), { statusCode: 503 });
  }
  return found;
}

/** The stored finance facts a ledger is built from. */
type PaymentSources = {
  states: Map<string, FinanceState>;
  recorded: Map<string, RecordedPayment>;
};

type FinanceSources = PaymentSources & {
  /** First day each deal's sponsor was followed up with, by deal id. */
  chased: Map<string, string>;
};

/** Payment rows and invoice state for the whole portfolio. */
async function portfolioPaymentSources(client: DynamoDBDocumentClient): Promise<PaymentSources> {
  const [financeStates, financePayments] = await Promise.all([
    listCrmItems(client, 'SPONSOR_FINANCE#'),
    listCrmItems(client, 'SPONSOR_FINANCE_PAYMENT#'),
  ]);
  const states = new Map<string, FinanceState>();
  const recorded = new Map<string, RecordedPayment>();
  for (const item of [...financeStates, ...financePayments]) {
    if (item.recordType === 'sponsor-finance') states.set(String(item.dealId), item as unknown as FinanceState);
    else if (item.recordType === 'sponsor-finance-payment') recorded.set(String(item.id), item as unknown as RecordedPayment);
  }
  return { states, recorded };
}

async function portfolioSources(client: DynamoDBDocumentClient): Promise<FinanceSources> {
  const [payments, chased] = await Promise.all([portfolioPaymentSources(client), chaseDates(client)]);
  return { ...payments, chased };
}

/**
 * The finance facts of the named deals only: each deal's state by its key,
 * the payments those states name by theirs, and the deals' own Tasks. What a
 * record page costs is its record, not the portfolio.
 */
async function dealSources(client: DynamoDBDocumentClient, dealIds: string[], tasks?: Task[]): Promise<FinanceSources> {
  const [stateItems, chased] = await Promise.all([
    getCrmItems(client, dealIds.map(financeKey)),
    dealChaseDates(client, dealIds, tasks),
  ]);
  const states = new Map<string, FinanceState>();
  for (const item of stateItems) {
    if (item.recordType === 'sponsor-finance') states.set(String(item.dealId), item as unknown as FinanceState);
  }
  const recordedIds = [...states.values()].flatMap((state) => state.recordedPaymentIds || []);
  const recorded = new Map<string, RecordedPayment>();
  for (const item of await getCrmItems(client, [...new Set(recordedIds)])) {
    if (item.recordType === 'sponsor-finance-payment') recorded.set(String(item.id), item as unknown as RecordedPayment);
  }
  return { states, recorded, chased };
}

/**
 * Sponsor CRM rows by key, each its own read, issued together. The portal's
 * role may batch-read the bookkeeping and Task tables only, and a record page
 * names a handful of keys.
 */
async function getCrmItems(client: DynamoDBDocumentClient, keys: string[]) {
  const items = await Promise.all(keys.map(async (key) =>
    (await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: key, SK: key } }))).Item as Record<string, unknown> | undefined));
  return items.filter((item): item is Record<string, unknown> => Boolean(item));
}

/**
 * Portfolio view of every deal's money: what to follow up on today, what is
 * outstanding, and when cash is expected. Built from stored finance state
 * plus linked ledger amounts; per-deal reconciliation proof stays in the
 * deal projection.
 */
export type CrmPreload = {
  organizations: Array<Record<string, unknown> & { id: string }>;
  deals: Array<Record<string, unknown> & { id: string }>;
  deliverables: Array<Record<string, unknown> & { id: string }>;
};

export async function financeLedger(
  client: DynamoDBDocumentClient,
  today = berlinDate(),
  preload?: CrmPreload,
): Promise<FinanceLedger> {
  const [organizations, deals, deliverables, sources] = await Promise.all([
    preload?.organizations ?? listCrmRecords(client, 'organization'),
    preload?.deals ?? listCrmRecords(client, 'deal'),
    preload?.deliverables ?? listCrmRecords(client, 'deliverable'),
    portfolioSources(client),
  ]);
  return buildLedger(client, today, { organizations, deals, deliverables }, sources);
}

/** Payment-matching candidates. Their order does not include Task chase history. */
export async function financePaymentRows(client: DynamoDBDocumentClient, today = berlinDate()): Promise<Omit<LedgerRow, 'followUp'>[]> {
  const [organizations, deals, deliverables, payments] = await Promise.all([
    listCrmRecords(client, 'organization'),
    listCrmRecords(client, 'deal'),
    listCrmRecords(client, 'deliverable'),
    portfolioPaymentSources(client),
  ]);
  const ledger = await buildLedger(client, today, { organizations, deals, deliverables }, { ...payments, chased: new Map() });
  return ledger.rows.map(({ followUp, ...row }) => row);
}

function invoicePaymentFacts(
  state: FinanceState,
  recorded: PaymentSources['recorded'],
  sources: Map<string, Record<string, unknown>>,
  today: string,
) {
  let coherent = true;
  let paid = 0n;
  const paymentDates: string[] = [];
  const yearPaid: bigint[] = [];
  for (const linkId of state.paymentLinkIds) {
    const source = sources.get(linkId.split('#').at(-1)!);
    if (!source) { coherent = false; continue; }
    try {
      const amount = paymentAmountInInvoiceCurrency(source, state.currency);
      paid += amount;
      const date = String(source.paidDate || source.transactionDate || '');
      paymentDates.push(date);
      if (date.slice(0, 4) === today.slice(0, 4)) yearPaid.push(amount);
    } catch { coherent = false; }
  }
  const unconfirmed: NonNullable<LedgerRow['recordedPayments']> = [];
  for (const id of state.recordedPaymentIds || []) {
    const record = recorded.get(id);
    if (!record || record.currency !== state.currency) { coherent = false; continue; }
    unconfirmed.push({ id: record.paymentId, amount: record.amount, receivedOn: record.receivedOn });
    scaledMoney(record.amount);
    // A report awaits verification; it is visible but is not booked cash.
  }
  const due = state.amountDue ? scaledMoney(state.amountDue) : undefined;
  const settlement = due !== undefined && state.currency ? settlementBalance(due, paid, state.currency, state.settlementAdjustment)
    : { adjusted: 0n, outstanding: 0n, coherent: !state.settlementAdjustment };
  if (!settlement.coherent) coherent = false;
  const states_ = deriveStates(state, paid + settlement.adjusted, due, coherent, today);
  const outstanding = due !== undefined && coherent ? settlement.outstanding : undefined;
  return { states_, unconfirmed, paid, adjusted: settlement.adjusted, outstanding, paymentDates, yearPaid };
}

function readLinkedPayments(client: DynamoDBDocumentClient, states: PaymentSources['states']) {
  const linkedIds = [...states.values()].flatMap((state) => state.paymentLinkIds.map((id) => id.split('#').at(-1)!));
  return ledgerSources(client, [...new Set(linkedIds)]);
}

/** Only the invoice, payment and timing states used by CRM list money labels. */
export async function listDealMoneyStates(
  client: DynamoDBDocumentClient,
  today: string,
  deals: Promise<CrmPreload['deals']>,
): Promise<Map<string, ReturnType<typeof deriveStates>>> {
  const facts = new Map<string, ReturnType<typeof deriveStates>>();
  if (!financeEnabled()) return facts;
  const paymentSources = portfolioPaymentSources(client).then(async (payments) => ({
    ...payments,
    linked: await readLinkedPayments(client, payments.states),
  }));
  const [records, { states, recorded, linked }] = await Promise.all([deals, paymentSources]);
  for (const { id } of records) {
    const state = states.get(id);
    if (!state?.issuedOn || state.voidedAt) continue;
    facts.set(id, invoicePaymentFacts(state, recorded, linked, today).states_);
  }
  return facts;
}

async function buildLedger(
  client: DynamoDBDocumentClient,
  today: string,
  { organizations, deals, deliverables }: CrmPreload,
  { states, recorded, chased }: FinanceSources,
): Promise<FinanceLedger> {
  const sources = await readLinkedPayments(client, states);
  const orgName = new Map<string, string>(organizations.map((item) => [item.id, String(item.displayName || 'Unknown sponsor')]));
  const rows: LedgerRow[] = [];
  const totals = new Map<string, { outstanding: bigint; overdue: bigint; notInvoiced: bigint; paidThisYear: bigint }>();
  const forecast = new Map<string, { bucket: string; currency: string; amount: bigint; dealIds: string[] }>();
  const total = (currency: string) => {
    if (!totals.has(currency)) totals.set(currency, { outstanding: 0n, overdue: 0n, notInvoiced: 0n, paidThisYear: 0n });
    return totals.get(currency)!;
  };
  const addForecast = (bucket: string, currency: string, amount: bigint, dealId: string) => {
    const key = `${bucket}#${currency}`;
    const entry = forecast.get(key) || { bucket, currency, amount: 0n, dealIds: [] };
    entry.amount += amount;
    entry.dealIds.push(dealId);
    forecast.set(key, entry);
  };

  for (const deal of deals) {
    const state = states.get(deal.id);
    if ((deal.archivedAt || deal.active === false || deal.status === 'lost') && !(state?.issuedOn && !state.voidedAt)) continue;
    const dealDeliverables = deliverables.filter((item) => item.dealId === deal.id && !item.archivedAt);
    const delivered = deliveredOn(dealDeliverables);
    const upcoming = dealDeliverables
      .filter((item) => !item.publishedAt && item.plannedPublicationDate && String(item.plannedPublicationDate) >= today)
      .map((item) => String(item.plannedPublicationDate)).sort()[0];
    const base = {
      dealId: deal.id,
      organizationId: String(deal.organizationId || ''),
      organizationName: orgName.get(String(deal.organizationId)) || 'Unknown sponsor',
      ...(typeof deal.title === 'string' && deal.title ? { dealTitle: deal.title } : {}),
      dealStatus: String(deal.status),
      ...(deal.productKind ? { productKind: String(deal.productKind) } : {}),
      ...(delivered ? { deliveredOn: delivered } : {}),
      ...(upcoming ? { nextDeliverableOn: upcoming } : {}),
    };
    if (!state) {
      rows.push({
        ...base, invoiceState: 'unclassified', paymentState: 'not-applicable', timingState: 'not-applicable',
        followUp: deriveFollowUp({ dealStatus: String(deal.status), invoiceState: 'unclassified', paymentState: 'not-applicable', deliveredOn: delivered }, today),
      });
      continue;
    }
    const { states_, unconfirmed, paid, adjusted, outstanding, paymentDates, yearPaid } =
      invoicePaymentFacts(state, recorded, sources, today);
    const followUp = deriveFollowUp({
      dealStatus: String(deal.status), ...states_, reportedPayments: unconfirmed.length > 0,
      requestBy: state.invoiceRequestedAt ? undefined : state.requestBy,
      expectedInvoiceBy: state.expectedInvoiceBy, dueOn: state.dueOn, sentOn: state.sentOn, chasedOn: chased.get(deal.id), waitingOn: state.waitingOn, deliveredOn: delivered,
    }, today);
    const row: LedgerRow = {
      ...base,
      ...(state.amountDue ? { amountDue: state.amountDue } : {}),
      ...(state.currency ? { currency: state.currency } : {}),
      ...states_,
      ...(state.invoiceNumber ? { invoiceNumber: state.invoiceNumber } : {}),
      ...(state.issuedOn ? { issuedOn: state.issuedOn } : {}),
      ...(state.sentOn ? { sentOn: state.sentOn } : {}),
      ...(state.dueOn ? { dueOn: state.dueOn } : {}),
      ...(states_.timingState === 'overdue' && state.dueOn ? { daysOverdue: daysBetween(state.dueOn, today) } : {}),
      ...(outstanding !== undefined ? { paid: displayMoney(paid), adjusted: displayMoney(adjusted), outstanding: displayMoney(outstanding) } : {}),
      ...(paymentDates.length ? { lastPaymentOn: paymentDates.sort().at(-1) } : {}),
      ...(unconfirmed.length ? { recordedPayments: unconfirmed } : {}),
      ...(state.settlementAdjustment ? { settlementAdjustment: state.settlementAdjustment } : {}),
      ...(state.waitingOn ? { waitingOn: state.waitingOn } : {}),
      followUp,
    };
    rows.push(row);
    if (!state.currency || state.voidedAt || state.invoiceRequirement !== 'required') continue;
    const bucket = total(state.currency);
    bucket.paidThisYear += yearPaid.reduce((sum, value) => sum + value, 0n);
    if (outstanding === undefined || outstanding <= 0n) continue;
    if (states_.invoiceState !== 'issued') {
      bucket.notInvoiced += outstanding;
      addForecast('not-invoiced', state.currency, outstanding, deal.id);
    } else {
      bucket.outstanding += outstanding;
      if (states_.timingState === 'overdue') {
        bucket.overdue += outstanding;
        addForecast('overdue', state.currency, outstanding, deal.id);
      } else {
        addForecast(state.dueOn ? state.dueOn.slice(0, 7) : 'no-due-date', state.currency, outstanding, deal.id);
      }
    }
  }

  rows.sort((left, right) =>
    followUpUrgency(left.followUp) - followUpUrgency(right.followUp)
    || String(left.followUp.since || '9999').localeCompare(String(right.followUp.since || '9999'))
    || left.organizationName.localeCompare(right.organizationName)
    || left.dealId.localeCompare(right.dealId));
  const order = (bucket: string) => bucket === 'overdue' ? '0' : bucket === 'not-invoiced' ? '9' : `1${bucket}`;
  return {
    asOf: today,
    rows,
    followUps: rows.filter((row) => row.followUp.party === 'us' && FOLLOW_UP_CODES.has(row.followUp.code)),
    totals: [...totals.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([currency, value]) => ({
      currency,
      outstanding: displayMoney(value.outstanding),
      overdue: displayMoney(value.overdue),
      notInvoiced: displayMoney(value.notInvoiced),
      paidThisYear: displayMoney(value.paidThisYear),
    })),
    forecast: [...forecast.values()]
      .sort((left, right) => order(left.bucket).localeCompare(order(right.bucket)) || left.currency.localeCompare(right.currency))
      .map((entry) => ({ ...entry, amount: displayMoney(entry.amount) })),
  };
}

/** Each deal's money facts from the ledger, keyed by deal id; empty while sponsor finance is off. */
export async function dealMoneyFacts(client: DynamoDBDocumentClient, today: string, preload: CrmPreload): Promise<Map<string, LedgerRow>> {
  const facts = new Map<string, LedgerRow>();
  if (!financeEnabled()) return facts;
  for (const row of (await financeLedger(client, today, preload)).rows) facts.set(row.dealId, row);
  return facts;
}

/**
 * Money facts of the deals in `records` (a deal page, one company's deals),
 * read by those deals' keys instead of from the whole portfolio. `records`
 * carries the deals with their organizations and deliverables; `tasks`, when
 * the caller already read the deals' Tasks, saves reading them again.
 */
export async function scopedDealMoneyFacts(
  client: DynamoDBDocumentClient,
  today: string,
  records: CrmPreload,
  tasks?: Task[],
): Promise<Map<string, LedgerRow>> {
  const facts = new Map<string, LedgerRow>();
  if (!financeEnabled() || !records.deals.length) return facts;
  const sources = await dealSources(client, records.deals.map((deal) => deal.id), tasks);
  for (const row of (await buildLedger(client, today, records, sources)).rows) facts.set(row.dealId, row);
  return facts;
}

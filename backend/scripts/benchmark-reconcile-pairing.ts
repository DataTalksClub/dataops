// From backend/: node --import tsx scripts/benchmark-reconcile-pairing.ts
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_TOLERANCES, pairAll,
  type BankTx, type LedgerRow, type ManualDecisions, type ReceivedInvoiceDocumentCandidate,
} from "../src/reconcile/month";

const ledger: LedgerRow[] = [];
const bank: BankTx[] = [];
const receivedInvoiceDocuments: ReceivedInvoiceDocumentCandidate[] = [];
const decisions: ManualDecisions = { pairs: [], rejected: [], exceptions: {}, proofs: {} };
for (let index = 0; index < 1200; index++) {
  const date = (lag: number) => new Date(Date.UTC(2025, 0, 1 + (index * 17 % 365) + lag)).toISOString().slice(0, 10);
  const counterparty = `Synthetic vendor${index % 83}`;
  const invoiceNumber = `INV-${10000 + index}`;
  const amount = ((index % 7 === 0 ? 1 : -1) * (15 + (index * 311 % 19107) / 100)).toFixed(2);
  const currency = index % 8 === 0 ? "USD" : "EUR";
  const amountEur = currency === "USD" ? (Number(amount) * 0.9).toFixed(2) : undefined;
  ledger.push({ id: `ledger-${index}`, date: date(0), amount, currency, amountEur, counterparty, invoiceNumber, documents: [], needsReview: index % 59 === 0 });
  bank.push({
    key: `bank-${index}`, statementId: "synthetic", accountId: `account-${index % 4}`, date: date(index % 9 - 4),
    amount: amountEur ?? (index % 13 === 0 ? (Number(amount) * 1.02).toFixed(2) : amount),
    currency: "EUR", counterparty, reference: invoiceNumber, ...(amountEur ? { origAmount: amount, origCurrency: currency } : {}),
  });
  if (index % 5 === 0) {
    receivedInvoiceDocuments.push({
      id: `received-${index}`, date: date(2), amount: index % 10 === 0 ? amount : "-8.91", currency, counterparty,
      direction: Number(amount) > 0 ? "income" : "expense",
    });
  }
  if (index % 19 === 0) decisions.pairs.push({ bankKey: `bank-${index}`, transactionId: `ledger-${index}`, by: "synthetic", at: date(0) });
  if (index % 29 === 0) decisions.rejected.push(`bank-${index}|ledger-${index}`);
}

const run = () => pairAll(bank, ledger, decisions, DEFAULT_TOLERANCES, undefined, { receivedInvoiceDocuments });
const samples: number[] = [];
let result = run();
for (let iteration = 0; iteration < 15; iteration++) {
  const started = performance.now();
  result = run();
  samples.push(performance.now() - started);
}
samples.sort((left, right) => left - right);
const orderedResult = [[...result.pairs], [...result.ambiguous], [...result.ambiguousLedger]];
console.log(JSON.stringify({
  ledger: ledger.length, bank: bank.length, received: receivedInvoiceDocuments.length,
  pairs: result.pairs.size, ambiguousBank: result.ambiguous.size, ambiguousLedger: result.ambiguousLedger.size,
  orderedResultSha256: createHash("sha256").update(JSON.stringify(orderedResult)).digest("hex"),
  medianMs: Number(samples[7].toFixed(1)), p95Ms: Number(samples[14].toFixed(1)),
}));

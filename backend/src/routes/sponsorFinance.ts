import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { LambdaEvent, LambdaResponse } from '../types';
import { createPaymentFollowUpTask, withPaymentFollowUpTasks } from '../sponsorFinance/paymentFollowUp';
import { syncDealInvoiceTaskAfterWrite } from '../sponsorFinance/invoiceTask';
import {
  classifyFinance,
  clearProposalClassification,
  financeActor,
  financeEnabled,
  deleteRecordedPayment,
  getFinanceState,
  issueInvoice,
  linkInvoice,
  linkPayment,
  listFinanceCandidates,
  listFinanceHistory,
  projectFinance,
  recordInvoiceRequest,
  recordPayment,
  receivePayment,
  correctInvoice,
  correctReceipt,
  updateReceiptConversion,
  updateReceiptMetadata,
  attachPaymentEvidence,
  recordSettlementAdjustment,
  removeSettlementAdjustment,
  unlinkFinanceSource,
  updateFollowThrough,
  voidFinance,
} from '../sponsorFinance/repository';
import { financeLedger } from '../sponsorFinance/ledger';
import {
  decidePaymentMailCandidate,
  getPaymentMailCandidate,
  ingestPaymentMail,
  listPaymentMailCandidates,
  validateMail,
} from '../sponsorFinance/paymentMail';
import { pollPaymentMail } from '../sponsorFinance/paymentMailPoll';
import { dealProjectionContext } from '../sponsorFinance/context';
import { OPAQUE } from '../sponsorFinance/core';
import { parseJsonObjectEventOrEmpty as parse } from '../http';
import { recordRequestError } from '../requestErrorLog';

const headers = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
// Kept separate from http.noStoreJson: also includes X-Content-Type-Options: nosniff.
const json = (statusCode: number, body: unknown): LambdaResponse => ({ statusCode, headers, body: JSON.stringify(body) });
const header = (event: LambdaEvent, name: string) => Object.entries(event.headers || {})
  .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] || '';

export async function handleSponsorFinanceRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (!path.includes('/finance')) return null;
  if (!financeEnabled()) return json(404, { error: 'Finance follow-through is disabled' });
  if (path === '/api/sponsor-crm/finance/ledger') {
    if (method !== 'GET') return json(405, { error: 'Method not allowed' });
    try {
      await financeActor(client, header(event, 'x-user-id'));
      const today = event.queryStringParameters?.today;
      return json(200, await financeLedger(client, today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : undefined));
    } catch (error) {
      const statusCode = Number((error as { statusCode?: number }).statusCode || 503);
      recordRequestError(error);
      return json(statusCode, {
        error: statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Finance data is temporarily unavailable; retry',
      });
    }
  }
  const paymentMailRoute = path.match(/^\/api\/sponsor-crm\/finance\/payment-mail(?:\/([^/]+))?(?:\/(confirmed|dismissed))?$/);
  if (paymentMailRoute) {
    const body = parse(event);
    if (!body) return json(400, { error: 'Invalid request' });
    try {
      const [, id, decision] = paymentMailRoute;
      const write = method !== 'GET';
      const actor = await financeActor(client, header(event, 'x-user-id'), write);
      if (!id && method === 'GET') {
        return json(200, { items: await listPaymentMailCandidates(client, event.queryStringParameters?.status) });
      }
      if (id === 'ingest' && !decision && method === 'POST') {
        if (!Array.isArray(body.mails)) return json(400, { error: 'mails must be an array' });
        if (body.mails.length > 100) return json(413, { error: 'At most 100 mails can be ingested per request' });
        const mails = body.mails.map(validateMail);
        const rows = (await financeLedger(client)).rows;
        return json(200, { results: await ingestPaymentMail(client, mails, rows) });
      }
      if (id === 'poll' && !decision && method === 'POST') {
        const days = body.days === undefined ? 14 : Number(body.days);
        if (!Number.isInteger(days) || days < 1 || days > 60) return json(400, { error: 'days must be a whole number from 1 to 60' });
        const polled = await pollPaymentMail(days);
        if (polled.state === 'deferred') return json(200, polled);
        const rows = (await financeLedger(client)).rows;
        const results = await ingestPaymentMail(client, polled.mails, rows);
        return json(200, { state: 'ok', scanned: polled.mails.length, results });
      }
      if (id && !decision && method === 'GET') {
        if (!/^pmc-[a-f0-9]{32}$/.test(id)) return json(404, { error: 'Payment mail candidate not found' });
        const item = await getPaymentMailCandidate(client, id);
        return item ? json(200, item) : json(404, { error: 'Payment mail candidate not found' });
      }
      if (id && decision && method === 'POST') {
        if (!/^pmc-[a-f0-9]{32}$/.test(id)) return json(404, { error: 'Payment mail candidate not found' });
        return json(200, await decidePaymentMailCandidate(client, id, decision as 'confirmed' | 'dismissed', actor.id));
      }
      return json(405, { error: 'Method not allowed' });
    } catch (error) {
      const statusCode = Number((error as { statusCode?: number }).statusCode || 503);
      if (statusCode >= 500) recordRequestError(error);
      return json(statusCode, { error: statusCode >= 500 ? 'Payment mail data is temporarily unavailable; retry' : (error as Error).message });
    }
  }
  const conversion = path.match(/^\/api\/sponsor-crm\/finance\/receipts\/([^/]+)\/conversion$/);
  if (conversion) {
    if (method !== 'PUT') return json(405, { error: 'Method not allowed' });
    const body = parse(event);
    if (!body) return json(400, { error: 'Invalid request' });
    try {
      const actor = await financeActor(client, header(event, 'x-user-id'), true);
      if (typeof body.amountEur !== 'string' || typeof body.rateSource !== 'string')
        return json(400, { error: 'amountEur and rateSource are required' });
      return json(200, await updateReceiptConversion(client, {
        actorId: actor.id, sourceId: conversion[1], amountEur: body.amountEur, rateSource: body.rateSource,
      }));
    } catch (error) {
      const statusCode = Number((error as { statusCode?: number }).statusCode || 503);
      if (statusCode >= 500) recordRequestError(error);
      return json(statusCode, { error: statusCode >= 500 ? 'Receipt conversion update failed; retry' : (error as Error).message });
    }
  }
  const metadata = path.match(/^\/api\/sponsor-crm\/finance\/receipts\/([^/]+)\/metadata$/);
  if (metadata) {
    if (method !== 'PUT') return json(405, { error: 'Method not allowed' });
    const body = parse(event);
    if (!body) return json(400, { error: 'Invalid request' });
    try {
      const actor = await financeActor(client, header(event, 'x-user-id'), true);
      const idempotencyKey = body.idempotencyKey;
      if (typeof body.expectedUpdatedAt !== 'string' || typeof body.counterparty !== 'string'
        || typeof body.description !== 'string' || typeof idempotencyKey !== 'string') {
        return json(400, { error: 'expectedUpdatedAt, counterparty, description and idempotencyKey are required' });
      }
      return json(200, await updateReceiptMetadata(client, {
        actorId: actor.id,
        sourceId: metadata[1],
        expectedUpdatedAt: body.expectedUpdatedAt,
        idempotencyKey,
        counterparty: body.counterparty,
        description: body.description,
      }));
    } catch (error) {
      const statusCode = Number((error as { statusCode?: number }).statusCode || 503);
      if (statusCode >= 500) recordRequestError(error);
      return json(statusCode, { error: statusCode >= 500 ? 'Receipt metadata update failed; retry' : (error as Error).message });
    }
  }
  const match = path.match(/^\/api\/sponsor-crm\/deals\/([^/]+)\/finance(?:\/(.*))?$/);
  if (!match || !OPAQUE.test(match[1])) return json(404, { error: 'Not found' });
  const dealId = match[1], action = match[2] || '';
  const body = parse(event);
  if (!body) return json(400, { error: 'Invalid request' });
  const actorId = header(event, 'x-user-id');
  try {
    const write = method !== 'GET';
    const actor = await financeActor(client, actorId, write || action.startsWith('candidates/'));
    // Every write branch re-projects after its mutation commits; that is where the
    // deal's invoice action catches up with the new finance state.
    const project = async () => {
      if (write) await syncDealInvoiceTaskAfterWrite(client, dealId, actor.id);
      return withPaymentFollowUpTasks(
        client,
        await projectFinance(client, dealId, actor.role, await dealProjectionContext(client, dealId)),
        await getFinanceState(client, dealId),
      );
    };
    if (method === 'GET' && !action) return json(200, await project());
    if (method === 'GET' && action === 'history') return json(200, { items: await listFinanceHistory(client, dealId) });
    if (method === 'GET' && (action === 'candidates/invoices' || action === 'candidates/payments')) {
      const state = await getFinanceState(client, dealId);
      if (!state) return json(409, { error: 'Finance state changed; reload and retry' });
      const limit = Number(event.queryStringParameters?.limit || 25);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return json(400, { error: 'Invalid pagination' });
      return json(200, await listFinanceCandidates(client, {
        kind: action.endsWith('invoices') ? 'document' : 'transaction',
        currency: state.currency,
        limit,
        cursor: event.queryStringParameters?.cursor,
      }));
    }
    const idempotencyKey = header(event, 'idempotency-key');
    const common = {
      actorId: actor.id,
      dealId,
      dealVersion: Number(body.dealVersion),
      expectedVersion: body.expectedVersion === undefined ? undefined : Number(body.expectedVersion),
      idempotencyKey,
    };
    if (method === 'PUT' && !action) {
      const result = await classifyFinance(client, { ...common, body });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'clear-proposal-classification') {
      const result = await clearProposalClassification(client, { ...common,
        expectedVersion: Number(body.expectedVersion), reason: body.reason, evidence: body.evidence });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'request') {
      const result = await recordInvoiceRequest(client, { ...common, expectedVersion: Number(body.expectedVersion) });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'invoice') {
      const result = await linkInvoice(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        sourceId: String(body.sourceId || ''),
        identityToken: String(body.identityToken || ''),
        ...(body.issuedOn !== undefined ? { issuedOn: String(body.issuedOn) } : {}),
        ...(body.dueOn !== undefined ? { dueOn: String(body.dueOn) } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'payments') {
      const result = await linkPayment(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        sourceId: String(body.sourceId || ''),
        identityToken: String(body.identityToken || ''),
        ...(body.replacesPaymentId !== undefined ? { replacesPaymentId: String(body.replacesPaymentId) } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    const unlink = action.match(/^(invoice|payments)\/([^/]+)$/);
    if (method === 'DELETE' && unlink) {
      const result = await unlinkFinanceSource(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        kind: unlink[1] === 'invoice' ? 'document' : 'transaction',
        sourceId: unlink[2],
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'issue') {
      const result = await issueInvoice(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        ...(body.invoiceNumber !== undefined && body.invoiceNumber !== '' ? { invoiceNumber: String(body.invoiceNumber) } : {}),
        issuedOn: String(body.issuedOn || ''),
        dueOn: String(body.dueOn || ''),
        ...(body.sentOn !== undefined ? { sentOn: String(body.sentOn) } : {}),
        ...(body.sourceId !== undefined && body.sourceId !== '' ? { sourceId: String(body.sourceId) } : {}),
        ...(body.identityToken !== undefined && body.identityToken !== '' ? { identityToken: String(body.identityToken) } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'invoice-correction') {
      const result = await correctInvoice(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        reason: String(body.reason || ''),
        ...(body.invoiceNumber !== undefined && body.invoiceNumber !== '' ? { invoiceNumber: String(body.invoiceNumber) } : {}),
        issuedOn: String(body.issuedOn || ''),
        dueOn: String(body.dueOn || ''),
        ...(body.sentOn !== undefined && body.sentOn !== '' ? { sentOn: String(body.sentOn) } : {}),
        ...(body.amountDue !== undefined ? { amountDue: body.amountDue } : {}),
        ...(body.sourceId !== undefined && body.sourceId !== '' ? { sourceId: String(body.sourceId) } : {}),
        ...(body.identityToken !== undefined && body.identityToken !== '' ? { identityToken: String(body.identityToken) } : {}),
        ...(body.expectedDocumentId !== undefined ? { expectedDocumentId: body.expectedDocumentId } : {}),
        ...(body.expectedDocumentIdentityToken !== undefined ? { expectedDocumentIdentityToken: body.expectedDocumentIdentityToken } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'settlement-adjustment') {
      const result = await recordSettlementAdjustment(client, { ...common, expectedVersion: Number(body.expectedVersion), body });
      return json(200, { result, projection: await project() });
    }
    if (method === 'DELETE' && action === 'settlement-adjustment') {
      const result = await removeSettlementAdjustment(client, { ...common, expectedVersion: Number(body.expectedVersion), reason: String(body.reason || '') });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'payment-evidence') {
      const result = await attachPaymentEvidence(client, {
        ...common, expectedVersion: Number(body.expectedVersion), documentId: String(body.documentId || ''),
        transactionIds: body.transactionIds as string[],
      });
      return json(200, { result, projection: await project() });
    }
    const receipt = action.match(/^receipts\/([^/]+)$/);
    if (method === 'PUT' && receipt) {
      const result = await correctReceipt(client, {
        ...common, expectedVersion: Number(body.expectedVersion), sourceId: receipt[1],
        receivedOn: String(body.receivedOn || ''), amount: String(body.amount || ''),
        currency: String(body.currency || ''), reference: String(body.reference || ''),
        ...(body.amountEur !== undefined ? { amountEur: String(body.amountEur) } : {}),
        ...(body.invoiceAmountEur !== undefined ? { invoiceAmountEur: String(body.invoiceAmountEur) } : {}),
        ...(body.category !== undefined ? { category: String(body.category) } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'receipts') {
      if (Object.hasOwn(body, 'statementRef')) {
        return json(400, { error: 'Use reference in receipt JSON; statementRef is an internal ledger field.' });
      }
      const result = await receivePayment(client, {
        ...common, expectedVersion: Number(body.expectedVersion),
        receivedOn: String(body.receivedOn || ''), amount: String(body.amount || ''),
        currency: String(body.currency || ''), reference: String(body.reference || ''),
        counterparty: String(body.counterparty || ''),
        ...(body.amountEur !== undefined ? { amountEur: String(body.amountEur) } : {}),
        ...(body.invoiceAmountEur !== undefined ? { invoiceAmountEur: String(body.invoiceAmountEur) } : {}),
        ...(body.category !== undefined ? { category: String(body.category) } : {}),
        ...(body.replacesPaymentId ? { replacesPaymentId: String(body.replacesPaymentId) } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'recorded-payments') {
      const result = await recordPayment(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        receivedOn: String(body.receivedOn || ''),
        amount: String(body.amount || ''),
        currency: String(body.currency || ''),
        method: String(body.method || ''),
        ...(body.reference !== undefined ? { reference: String(body.reference) } : {}),
      });
      return json(200, { result, projection: await project() });
    }
    const recorded = action.match(/^recorded-payments\/([^/]+)$/);
    if (method === 'DELETE' && recorded) {
      const result = await deleteRecordedPayment(client, {
        ...common, expectedVersion: Number(body.expectedVersion), paymentId: recorded[1],
      });
      return json(200, { result, projection: await project() });
    }
    if (method === 'PUT' && action === 'follow-through') {
      const result = await updateFollowThrough(client, { ...common, expectedVersion: Number(body.expectedVersion), body });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'follow-up') {
      // The Task is the result; the finance projection is unchanged (the
      // linked payment follow-up work is re-read with the projection on every GET).
      const result = await createPaymentFollowUpTask(client, {
        ...common,
        expectedVersion: Number(body.expectedVersion),
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.existingTaskId !== undefined ? { existingTaskId: body.existingTaskId } : {}),
        ...(body.reviewedOpenTasks !== undefined ? { reviewedOpenTasks: body.reviewedOpenTasks } : {}),
      });
      return json(201, {
        task: result.task,
        ...(result.replayed ? { replayed: true } : {}),
      });
    }
    if (method === 'POST' && action === 'void') {
      const result = await voidFinance(client, { ...common, expectedVersion: Number(body.expectedVersion), reason: String(body.reason || '') });
      return json(200, { result, projection: await project() });
    }
    if (method === 'POST' && action === 'reconcile') {
      return json(200, { projection: await project() });
    }
    return json(405, { error: 'Method not allowed' });
  } catch (error) {
    const statusCode = Number((error as { statusCode?: number }).statusCode || 409);
    recordRequestError(error);
    const outcome = (error as { outcome?: string }).outcome;
    const taskId = (error as { taskId?: string }).taskId;
    return json(statusCode, {
      error: statusCode === 503 && outcome === 'outcome_unknown'
        ? 'Finance outcome unknown; reload or retry with the same Idempotency-Key'
        : statusCode === 503 ? 'Finance data is temporarily unavailable; retry'
        : statusCode === 401 ? 'Unauthorized'
          : statusCode === 403 ? 'Forbidden'
            : statusCode === 400 || statusCode === 422 ? (error as Error).message
              : 'Finance state changed; reload and retry',
      ...(outcome ? { outcome } : {}),
      ...(taskId ? { taskId } : {}),
    });
  }
}

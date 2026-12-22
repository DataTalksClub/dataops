import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { LambdaEvent, LambdaResponse } from '../types';
import { extractPdfAgreementBlocks, type AgreementBlock } from '../documents/pdfAgreementBlocks';
import { berlinDate } from '../sponsorFinance/core';
import { realDate } from '../sponsorCrm/model';
import { getCrmRecord, listDealDeliverables, updateDealAtomic } from '../db/sponsorCrm';
import { draftSow, presignProvider } from '../sponsorContracts/sowDraft';
import { scopedDealMoneyFacts } from '../sponsorFinance/ledger';
import { lastViesCheck } from '../vies/service';
import { addTuitionEvidence, getTuitionAgreement } from '../db/tuition';
import {
  appendContractAudit,
  checkContractRateLimit,
  contractTokenHash,
  createContract,
  dealHasSignedContract,
  getContract,
  ipHash,
  isTrashableContract,
  listContractAudit,
  listContracts,
  listTrashedContracts,
  newSigningToken,
  recordContractFailedAttempt,
  restoreContract,
  trashContract,
  updateContract,
  validContractEmail,
} from '../db/sponsorContracts';
import { getUser } from '../db/users';
import { deleteSignature, savedSignature, saveSignature } from '../sponsorContracts/signatureProfile';
import { makeTransfer, validInk } from '../sponsorContracts/phoneSignature';
import { filledStudentPdf, studentBlocks, studentFields, studentTemplate } from '../sponsorContracts/studentDetails';
import { filledRecipientPdf, recipientDefaults, recipientFields, signedRecipientPdf } from '../sponsorContracts/recipientDetails';
import { expiredRecipient, reserveRecovery } from '../sponsorContracts/linkRecovery';
import { PDFDocument } from 'pdf-lib';
import { renderContractPdf, renderSignedDocumentPdf, renderTextPdf, sha256Hex, UnsupportedAgreementText, type AuditEvent } from '../sponsorContracts/pdf';
import { CONTRACT_EMAIL_FROM, DEFAULT_TOKEN_TTL_DAYS, publicContract, validateContractSigningLeadTime, validateContractTerms, type ContractRecord, type ContractSigner, type ContractStatus } from '../sponsorContracts/types';
import { deliverContractEmail, deliverContractEmailWithRetry, type ContractEmailDelivery } from '../sponsorContracts/emailDelivery';
import { readFile, saveDealAttachment, saveFile } from '../storage';
import { createDealAttachment } from '../db/dealAttachments';
import { parseJsonObjectEvent as parse } from '../http';
import { headerValue } from '../httpHeaders';
import { sponsorDocPortalBaseUrl } from './sponsorDocs';
import { deleteContractTemplate, getContractTemplate, parseContractTemplate, saveContractTemplate, templateDefinition, templateYaml, type ContractTemplate } from '../sponsorContracts/templates';
import { compileDefinition, definitionCountersigner, issueValues, parseDefinition, proofValues, signerDetails, type AgreementValues, type ContractDefinition } from '../sponsorContracts/contractDefinition';
import { renderDefinitionPdf, type MarkdownSignatures } from '../sponsorContracts/contractPdf';
import { snapshotDefinition } from '../sponsorContracts/legacyDefinition';

// Kept separate from http.json: also sends Cache-Control: no-store and Referrer-Policy: no-referrer, plus optional extraHeaders.
const json = (statusCode: number, body: unknown, extraHeaders?: Record<string, string>): LambdaResponse => ({ statusCode, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }, extraHeaders), body: JSON.stringify(body) });
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const actor = (event: LambdaEvent) => Object.entries(event.headers || {}).find(([entryKey]) => entryKey.toLowerCase() === 'x-user-id')?.[1] || '';

const query_pdf = (event: LambdaEvent) => event.queryStringParameters?.pdf === '1';

function requestIp(event: LambdaEvent): string {
  const forwarded = headerValue(event.headers, 'x-forwarded-for');
  return forwarded.split(',')[0].trim() || 'unknown';
}

function signingUrl(event: LambdaEvent, contractId: string, token: string): string {
  return sponsorDocPortalBaseUrl(event) + '/contracts/' + encodeURIComponent(contractId) + '?token=' + encodeURIComponent(token);
}

function providedToken(event: LambdaEvent, body?: Record<string, unknown> | null): string {
  const fromHeader = headerValue(event.headers, 'x-contract-token');
  if (fromHeader) return fromHeader;
  const fromQuery = event.queryStringParameters?.token;
  if (typeof fromQuery === 'string' && fromQuery.length > 0) return fromQuery;
  if (body && typeof body.token === 'string') return body.token;
  return '';
}

function providedSignerEmail(event: LambdaEvent, body?: Record<string, unknown> | null): string {
  const fromQuery = event.queryStringParameters?.email;
  if (typeof fromQuery === 'string' && fromQuery.trim()) return fromQuery.trim().toLowerCase();
  if (body && typeof body.email === 'string' && body.email.trim()) return body.email.trim().toLowerCase();
  return '';
}

/** The signer whose turn it is: earliest order without a signedAt. */
export function pendingSigner(contract: Record<string, any>): ContractSigner | undefined {
  return [...(contract.signers || [])].sort((a, b) => a.order - b.order).find((signer) => !signer.signedAt);
}

function findSignerByToken(contract: Record<string, any>, token: string, now = new Date()): ContractSigner | undefined {
  if (!token) return undefined;
  const hash = contractTokenHash(token);
  return (contract.signers || []).find((signer: any) =>
    signer.tokenHash === hash
    && Boolean(signer.tokenExpiresAt && Date.parse(signer.tokenExpiresAt) > now.getTime())
    && (
      // Link-only requests were never emailed: the link itself is the delivery.
      (signer.emailDeliveryState === 'skipped' && signer.emailReason === 'link_only')
      || (signer.emailDeliveryState === 'sent'
        && Boolean(signer.emailSentTo && String(signer.emailSentTo).trim().toLowerCase() === String(signer.email || '').trim().toLowerCase()))
    )
  );
}

/** Anonymous external requests: token-gated signing page reads and actions. */
export function isAnonymousSponsorContractRequest(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'POST' && /^\/api\/contracts\/[^/]+\/(request-link|student-details|recipient-details|markdown-details|phone-link|phone-upload|phone-status)$/.test(path)) return true;
  return /^(GET|POST)$/.test(m) && /^\x2Fapi\x2Fcontracts\x2F[^\x2F]+\x2F(signing|sign|decline)\x2F?$/.test(path);
}

async function renderAndStoreDraft(client: DynamoDBDocumentClient, contract: Record<string, any>) {
  const bytes = await renderContractPdf(contract.terms, { contractId: contract.id, signers: contract.signers || [] });
  const stored = await saveFile(contract.id, 'contract-draft.pdf', Buffer.from(bytes), 'application/pdf');
  return { storageProvider: stored.storageProvider, storagePath: stored.storagePath, storageUri: stored.storageUri };
}

async function respondPdf(client: DynamoDBDocumentClient, contract: Record<string, any>, which: 'signed' | 'draft', disposition: 'attachment' | 'inline' = 'attachment'): Promise<LambdaResponse> {
  const target = which === 'signed' ? contract.signedPdf : (contract.document?.source || contract.draftPdf);
  if (!target) return json(404, { error: 'No ' + which + ' PDF for this contract', code: 'contract_pdf_missing' });
  return pdfResponse(contract.id, await readFile(target), which, disposition);
}

function pdfResponse(id: string, bytes: Uint8Array, which: string, disposition: string): LambdaResponse {
  return { statusCode: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': disposition + '; filename="contract-' + id + '-' + which + '.pdf"', 'Cache-Control': 'no-store' }, body: Buffer.from(bytes).toString('base64'), isBase64Encoded: true };
}

async function readAgreementBlocks(contract: Record<string, any>): Promise<AgreementBlock[]> {
  const target = contract.document?.source || contract.signedPdf || contract.draftPdf;
  if (!target) return [];
  try {
    return await extractPdfAgreementBlocks(await readFile(target));
  } catch {
    return [];
  }
}

const KEY_TERM_FIELDS = ['option', 'courseDates', 'condition', 'nextSteps'] as const;

/** Optional plain-language terms shown on the signing page. Each is one line;
 * a field that does not apply to the document is simply left out. */
export function parseKeyTerms(raw: unknown): Record<string, string> | string {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'keyTerms must be an object';
  const input = raw as Record<string, unknown>;
  const terms: Record<string, string> = {};
  for (const field of KEY_TERM_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || /[\x00-\x1f]/.test(value) || value.trim().length > 300) return 'keyTerms.' + field + ' must be one line of at most 300 characters';
    if (value.trim()) terms[field] = value.trim();
  }
  const url = input.summaryUrl;
  if (url !== undefined && url !== null && url !== '') {
    let parsed: URL | null = null;
    try { parsed = new URL(String(url)); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || String(url).length > 500) return 'keyTerms.summaryUrl must be an https URL';
    terms.summaryUrl = parsed.toString();
  }
  return terms;
}

const SPONSOR_EMAIL_SUBJECT = 'DataTalks.Club sponsorship agreement - signature requested';

/** Signing-link email for one signer; esign documents get their own wording. */
function signingEmail(contract: Record<string, any>, signer: ContractSigner, url: string, expiresAt: string): { subject: string; body: string } {
  const newline = String.fromCharCode(10);
  const ownerApproval = contract.document?.ownerSigns && signer.order !== 0;
  const footer = [
    '',
    ownerApproval
      ? 'Sign in to DataOps to review and sign. Draw a signature for this agreement or use one you’ve already saved.'
      : 'Open the link to check your details, read the agreement and sign.',
    'Your private link expires on ' + new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC',
    }).format(new Date(expiresAt)) + ' UTC.',
    'Signing happens electronically under EU regulation 910/2014 (eIDAS) as a Simple Electronic Signature.',
  ];
  if (contract.document) {
    const first = contract.signers[0];
    const request = ownerApproval
      ? first.name + ' signed "' + contract.document.title + '". It’s your turn to review and sign.'
      : 'Please review and sign "' + contract.document.title + '".'
        + (isFormContract(contract) ? ' ' + contract.signers[1].name + ' will sign after you.'
          : contract.document.ownerSigns ? ' The client will sign after you.' : '');
    return {
      subject: (ownerApproval ? 'Ready for your signature: ' : 'DataTalks.Club - signature requested: ') + contract.document.title,
      body: [
        'Hello ' + (signer.name || signer.email) + ',',
        '',
        request,
        url,
        ...footer,
      ].join(newline),
    };
  }
  const actionVerb = signer.role === 'counter' ? 'counter-sign' : 'sign';
  return {
    subject: SPONSOR_EMAIL_SUBJECT,
    body: ['Hello ' + (signer.name || signer.email) + ',', '', 'Please review and ' + actionVerb + ' the sponsorship agreement for ' + contract.terms.company + ':', url, ...footer].join(newline),
  };
}

function initialSigningNotice(contract: Record<string, any>, signer: ContractSigner, owner: ContractSigner) {
  return {
    to: owner.email,
    subject: 'Sent to ' + signer.name + ' for signature: ' + contract.document.title,
    body: [
      'Hello ' + owner.name + ',',
      '',
      'We sent "' + contract.document.title + '" to ' + signer.name + ' (' + signer.email + ') for signature.',
      'It’s their turn to sign. We’ll email you your signing link once they’ve signed.',
    ].join('\n'),
  };
}

const DEFAULT_PRESIGNER = 'Alexey Grigorev (DataTalks.Club)';

function auditEventsOf(events: Record<string, any>[]): AuditEvent[] {
  return events.map((event: any) => ({
    action: String(event.action || event.newStatus || 'event'),
    at: String(event.createdAt || ''),
    ...(event.role ? { role: String(event.role) } : {}),
    ...(event.detail ? { detail: String(event.detail) } : {}),
    ...(event.ip ? { ip: String(event.ip) } : {}),
    ...(event.userAgent ? { userAgent: String(event.userAgent) } : {}),
  }));
}

async function requestSigningLink(client: DynamoDBDocumentClient, event: LambdaEvent, id: string, token: unknown, now: Date) {
  const accepted = json(202, { message: 'If this link is eligible, a new link will be sent to the email address on file.' });
  // Only the stored recipient and configured portal origin may influence delivery.
  // Never look up a caller-supplied email or use a forwarded host for this URL.
  const source = (event as { requestContext?: { http?: { sourceIp?: string } } }).requestContext?.http?.sourceIp || requestIp(event);
  if (!await reserveRecovery(client, 'source', source, now)) return accepted;
  if (!ID.test(id) || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return accepted;
  const contract = await getContract(client, id);
  if (!contract || contract.linkOnly || !['sent', 'viewed'].includes(contract.status)) return accepted;
  const signer = expiredRecipient(contract.signers, token, now);
  if (!signer || !validContractEmail(signer.email)) return accepted;
  if (!await reserveRecovery(client, 'link', token, now)) return accepted;

  const fresh = newSigningToken();
  const expiresAt = new Date(now.getTime() + DEFAULT_TOKEN_TTL_DAYS * 86400000).toISOString();
  const url = signingUrl({ ...event, headers: {} }, id, fresh);
  const mail = signingEmail(contract, signer, url, expiresAt);
  const delivery = await deliverContractEmail({ to: signer.email, ...mail });
  if (delivery.state !== 'sent') return accepted;
  const signers = contract.signers.map((item: ContractSigner) => item === signer ? {
    ...item, tokenHash: contractTokenHash(fresh), tokenExpiresAt: expiresAt,
    emailSentAt: delivery.sentAt || now.toISOString(), ...(delivery.messageId ? { emailMessageId: delivery.messageId } : {}),
  } : item);
  // The version guard prevents overwriting a concurrent staff resend or signature.
  await updateContract(client, contract, { signers }, {
    actorId: 'signer:' + signer.role, action: 'resent', role: signer.role,
    deliveryState: 'sent', detail: 'Expired signing link replaced on request',
  });
  return accepted;
}

/** The record a signing request belongs to, by name: its deal, company, person or tuition agreement. */
async function contractParent(client: DynamoDBDocumentClient, contract: Record<string, any>): Promise<{ kind: string; id: string; name: string } | null> {
  const kind = String(contract.recordKind || (contract.dealId ? 'deal' : ''));
  const id = String(contract.recordId || contract.dealId || '');
  if (!kind || !id) return null;
  if (kind === 'tuition-agreement') {
    const agreement = await getTuitionAgreement(client, id);
    return agreement ? { kind, id, name: String(agreement.title || '').trim() || 'Tuition agreement' } : null;
  }
  const record = await getCrmRecord(client, kind, id);
  if (!record) return null;
  if (kind !== 'deal') return { kind, id, name: String(record.displayName || record.name || '').trim() || (kind === 'organization' ? 'Company' : 'Person') };
  const organization = record.organizationId ? await getCrmRecord(client, 'organization', String(record.organizationId)) : null;
  return { kind, id, name: String(record.title || organization?.displayName || contract.terms?.company || '').trim() || 'Deal' };
}

export async function handleSponsorContractRoutes(reqPath: string, method: string, event: LambdaEvent, client: DynamoDBDocumentClient, opts: { skipAuth?: boolean; browserUserId?: string } = {}): Promise<LambdaResponse> {
  const m = method.toUpperCase();
  const body = parse(event);
  const query = event.queryStringParameters || {};
  const nowDate = new Date(Date.now());
  const wallToday = berlinDate(nowDate);
  const rawToday = typeof query.today === 'string' && query.today ? query.today : (body && typeof body.today === 'string' ? body.today : undefined);
  const today = realDate(rawToday) && String(rawToday) > wallToday ? String(rawToday) : wallToday;
  const contractMatch = reqPath.match(/^\x2Fapi\x2Fcontracts\x2F([^\x2F]+)(\x2F.+)?$/);
  const contractId = contractMatch ? decodeURIComponent(contractMatch[1]) : '';
  if (reqPath === '/api/contracts/signature-profile') {
    const user = opts.browserUserId && await getUser(client, opts.browserUserId);
    if (!user || user.disabled) return json(401, { error: 'Sign in to manage your signature.' });
    if (m === 'GET') return json(200, { signature: await savedSignature(client, user.id) || null });
    if (headerValue(event.headers, 'sec-fetch-site') === 'cross-site') return json(403, { error: 'Open the signing page in DataOps.' });
    if (m === 'DELETE') {
      await deleteSignature(client, user.id);
      return json(200, { deleted: true });
    }
    if (m !== 'PUT') return json(405, { error: 'Method not allowed' });
    if (!validInk(body?.ink)) return json(400, { error: 'Draw your signature before saving it.' });
    return json(200, await saveSignature(client, user.id, body.ink));
  }
  if (contractId && contractMatch?.[2] === '/approve' && m === 'POST') {
    if (!opts.browserUserId || headerValue(event.headers, 'sec-fetch-site') === 'cross-site') {
      return json(401, { error: 'Sign in to approve this agreement.' });
    }
    return handleSigningRequest(reqPath, m, event, client, contractId, body, today, nowDate, opts.browserUserId);
  }
  if (contractId && contractMatch?.[2] === '/request-link' && m === 'POST') {
    return requestSigningLink(client, event, contractId, body?.token, nowDate);
  }
  if (contractId && m === 'POST' && ['/student-details', '/recipient-details', '/markdown-details', '/phone-link', '/phone-upload', '/phone-status'].includes(contractMatch?.[2] || '')) {
    return handleSigningRequest(reqPath, m, event, client, contractId, body, today, nowDate);
  }
  // Anonymous token-gated signing endpoints never require a session.
  if (contractId && (reqPath.endsWith('/signing') || reqPath.endsWith('/sign') || reqPath.endsWith('/decline'))) {
    return await handleSigningRequest(reqPath, m, event, client, contractId, body, today, nowDate);
  }
  if (!actor(event) && !opts.skipAuth) return json(401, { error: 'Unauthorized' });

  if (reqPath.startsWith('/api/contracts/templates/')) {
    return handleContractTemplate(reqPath, m, event, client, body);
  }
  if (reqPath === '/api/contracts/issue' && m === 'POST') return issueFromDefinition(client, event, body);
  if (contractId && m === 'PATCH' && contractMatch?.[2] === '/draft') {
    const contract = await getContract(client, contractId);
    if (!contract || !isFormContract(contract)) return json(404, { error: 'Contract draft not found' });
    if (contract.status !== 'draft' || contract.document.source) return json(409, { error: 'This agreement is locked for signing.' });
    const source = await draftDefinition(client, contract);
    if (!source) return json(409, { error: 'The source template is unavailable.' });
    return fillDraft(client, contract, source.definition, body, actor(event));
  }

  // Staff: short-lead Statement of Work generated from the knowledge template
  // with the deal's data, signed through esign. Dry run unless send/linkOnly.
  if (reqPath === '/api/contracts/sow' && m === 'POST') {
    if (!body) return json(400, { error: 'Invalid JSON' });
    return await handleSowRequest(body, event, client, today);
  }

  // Staff: create a contract for a deal
  if (reqPath === '/api/contracts' && m === 'POST') {
    if (!body) return json(400, { error: 'Invalid JSON' });
    if (!ID.test(String(body.dealId || ''))) return json(400, { error: 'Invalid dealId' });
    const deal = await getCrmRecord(client, 'deal', String(body.dealId));
    if (!deal || deal.archivedAt) return json(422, { error: 'Invalid deal reference' });
    const validated = validateContractTerms(body.terms, today);
    if (validated.error || !validated.terms) return json(400, { error: validated.error || 'Invalid contract terms' });
    const sponsorSigner = await resolveSponsorSigner(client, body, deal);
    if (typeof sponsorSigner === 'string') return json(400, { error: sponsorSigner });
    const counterSigner = counterSignerFromBody(body);
    if (typeof counterSigner === 'string') return json(400, { error: counterSigner });
    const signers = orderedSigners(sponsorSigner, counterSigner, validated.terms.signingOrder);
    const created = await createContract(client, {
      dealId: deal.id, organizationId: deal.organizationId, status: 'draft', terms: validated.terms, signers,
    }, actor(event) || 'test-staff');
    const draftPdf = await renderAndStoreDraft(client, created);
    const withPdf = await updateContract(client, created, { draftPdf });
    return json(201, publicContract(withPdf as unknown as ContractRecord));
  }

  // Staff: list contracts (optionally for one deal)
  if (reqPath === '/api/contracts' && m === 'GET') {
    const items = await listContracts(client, query.dealId && ID.test(query.dealId) ? query.dealId : undefined);
    return json(200, { items: items.map(publicContract), nextCursor: null });
  }
  if (reqPath === '/api/contracts/trash' && m === 'GET') {
    return json(200, { items: (await listTrashedContracts(client)).map(publicContract), nextCursor: null });
  }
  if (contractId && !ID.test(contractId)) return json(400, { error: 'Invalid contract id' });
  const lifecycleAction = contractMatch?.[2];
  if (contractId && m === 'POST' && (lifecycleAction === '/trash' || lifecycleAction === '/restore')) {
    const contract = await getContract(client, contractId, { includeTrash: true });
    if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
    if (!isTrashableContract(contract)) {
      return json(409, { error: 'Only standalone signing documents without a linked business record can be moved to trash or restored.', code: 'contract_trash_unavailable' });
    }
    if (contract.purgeClaimedAt) {
      return json(409, { error: 'The 60-day trash period has ended and this document is being removed.', code: 'contract_purge_in_progress' });
    }
    try {
      const updated = lifecycleAction === '/trash'
        ? await trashContract(client, contract, actor(event), nowDate)
        : await restoreContract(client, contract, actor(event));
      return json(200, { contract: publicContract(updated) });
    } catch (error) {
      if (['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error).name)) {
        return json(409, { error: 'The document changed. Reload it before trying again.', code: 'contract_version_conflict' });
      }
      throw error;
    }
  }
  if (contractId && m === 'GET' && !reqPath.endsWith('/pdf') && !reqPath.endsWith('/audit')) {
    const contract = await getContract(client, contractId);
    if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
    const parent = await contractParent(client, contract);
    return json(200, {
      ...publicContract(contract), ...(parent ? { parent } : {}),
      ...(contract.status === 'draft' && contract.studentDetails ? { studentDetails: contract.studentDetails } : {}),
    });
  }

  // Staff: download draft or signed PDF
  const pdfMatch = contractId && reqPath.endsWith('/pdf');
  if (pdfMatch && m === 'GET') {
    const contract = await getContract(client, contractId);
    if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
    const which = query.which === 'draft' ? 'draft' : (contract.signedPdf ? 'signed' : 'draft');
    try {
      if (which === 'draft' && isFormContract(contract) && !contract.document.source) {
        const source = await draftDefinition(client, contract);
        if (!source || !contract.studentDetails) return json(409, { error: 'Fill in the draft before downloading a PDF.' });
        const bytes = await renderDefinitionPdf(source.definition, contract.studentDetails);
        return pdfResponse(contract.id, bytes, 'draft', 'attachment');
      }
      return await respondPdf(client, contract, which);
    } catch (error) {
      return json(503, { error: 'Stored PDF is unavailable: ' + String((error as Error).message || error), code: 'contract_pdf_unavailable' });
    }
  }

  // Staff: per-event audit trail
  const auditMatch = contractId && reqPath.endsWith('/audit');
  if (auditMatch && m === 'GET') {
    const contract = await getContract(client, contractId);
    if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
    const events = await listContractAudit(client, contractId);
    return json(200, { items: events });
  }

  // Staff: tamper check - recompute the SHA-256 of the stored signed PDF
  const verifyMatch = contractId && reqPath.endsWith('/verify');
  if (verifyMatch && m === 'POST') {
    const contract = await getContract(client, contractId);
    if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
    if (!contract.signedPdf) return json(409, { error: 'Contract has no signed PDF yet', code: 'contract_not_signed' });
    try {
      const bytes = await readFile(contract.signedPdf);
      const actual = sha256Hex(bytes);
      const intact = actual === contract.signedPdf.sha256;
      await appendContractAudit(client, contractId, { actorId: actor(event) || 'system', action: intact ? 'verified' : 'tamper-detected', detail: 'sha256 ' + actual });
      return json(200, { intact, expected: contract.signedPdf.sha256, actual });
    } catch (error) {
      return json(503, { error: 'Stored PDF is unavailable: ' + String((error as Error).message || error), code: 'contract_pdf_unavailable' });
    }
  }

  // Staff: send (or resend). Mints an expiring single-use token for each
  // unsigned signer, emails each signer their unique link at their recorded
  // address in signing order, and records truthful per-signer delivery state
  // and append-only audit events.
  if (contractId && (reqPath.endsWith('/send') || reqPath.endsWith('/resend')) && m === 'POST') {
    let contract = await getContract(client, contractId);
    if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
    if (contract.status === 'signed') return json(409, { error: 'Contract is already signed', code: 'contract_already_signed' });
    if (contract.status === 'declined') return json(409, { error: 'Contract was declined; create a new contract', code: 'contract_declined' });
    const expiresDays = Number((body || {}).expiresDays || DEFAULT_TOKEN_TTL_DAYS);
    if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 60) return json(400, { error: 'expiresDays must be a whole number from 1 to 60' });
    if (isFormContract(contract) && contract.status !== 'draft' && !reqPath.endsWith('/resend') && pendingSigner(contract)?.order === 0) {
      return json(409, { error: 'The student already has an invitation. Use resend to replace it.' });
    }
    if (isFormContract(contract) && contract.status === 'draft') {
      if (!contract.studentDetails) return json(409, { error: 'Fill in the draft before sending it.' });
      if (Date.parse(contract.sendInProgressUntil || '') > Date.now()) return json(409, { error: 'Sending is already in progress.' });
      try {
        const changes: Record<string, unknown> = { sendInProgressUntil: new Date(Date.now() + 120_000).toISOString() };
        if (!contract.document.markdown) {
          const source = await draftDefinition(client, contract);
          if (!source) return json(409, { error: 'The source template is unavailable.' });
          // A form document snapshots its definition and renders on demand;
          // the hash binds the exact definition plus the operator prefill.
          changes.document = { ...contract.document, markdown: true, definition: source.yaml,
            sha256: sha256Hex(Buffer.from(source.yaml + '\n' + JSON.stringify(contract.studentDetails))) };
        }
        if (body?.linkOnly === true) changes.linkOnly = true;
        contract = await updateContract(client, contract, changes);
      } catch (error) {
        if (contractVersionConflict(error)) return json(409, { error: 'The draft changed. Reload it before trying again.' });
        throw error;
      }
    }
    const existingSigners: ContractSigner[] = [...(contract.signers || [])].sort((a, b) => a.order - b.order);
    const unsignedSigners = existingSigners.filter((signer) => !signer.signedAt);
    if (unsignedSigners.length === 0) return json(409, { error: 'No unsigned signer to send to', code: 'contract_no_pending_signer' });
    const sequentialDelivery = contract.document?.ownerSigns && !contract.linkOnly;
    const eligibleSigners = sequentialDelivery ? unsignedSigners.slice(0, 1) : unsignedSigners;
    const resend = reqPath.endsWith('/resend');
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + expiresDays * 86400000).toISOString();
    const hasActiveSentLink = (signer: ContractSigner) =>
      signer.emailDeliveryState === 'sent'
      && Boolean(signer.emailSentTo && signer.tokenHash && signer.tokenExpiresAt && Date.parse(signer.tokenExpiresAt) > now.getTime());
    const needsRetryOnly = !resend
      && eligibleSigners.some((signer) => !hasActiveSentLink(signer))
      && eligibleSigners.some((signer) => hasActiveSentLink(signer));
    const urls: Record<string, string> = {};
    const emailDeliveries: Record<string, ContractEmailDelivery> = {};
    const signers: ContractSigner[] = [];
    const auditEntries: Record<string, unknown>[] = [];
    const staffActor = actor(event) || 'test-staff';

    for (const signer of existingSigners) {
      if (!eligibleSigners.includes(signer)) {
        signers.push(signer);
        continue;
      }
      if (needsRetryOnly && hasActiveSentLink(signer)) {
        signers.push(signer);
        emailDeliveries[signer.role] = {
          state: 'sent',
          from: CONTRACT_EMAIL_FROM,
          to: signer.emailSentTo || signer.email,
          subject: signingEmail(contract, signer, '', expiresAt).subject,
          ...(signer.emailMessageId ? { messageId: signer.emailMessageId } : {}),
          ...(signer.emailSentAt ? { sentAt: signer.emailSentAt } : {}),
        };
        continue;
      }
      if (contract.linkOnly) {
        // Link-only: mint the expiring token and hand the link back; no DataOps email.
        const linkToken = newSigningToken();
        urls[signer.role] = signingUrl(event, contractId, linkToken);
        signers.push({
          role: signer.role, name: signer.name, email: signer.email, order: signer.order,
          ...(signer.viewedAt ? { viewedAt: signer.viewedAt } : {}),
          tokenHash: contractTokenHash(linkToken), tokenExpiresAt: expiresAt,
          emailDeliveryState: 'skipped', emailReason: 'link_only',
        });
        auditEntries.push({
          actorId: staffActor, action: resend ? 'link-reminted' : 'link-minted', role: signer.role, recipient: signer.email,
          detail: 'Signing link minted for ' + signer.email + ' without email (link only)',
        });
        continue;
      }
      const token = newSigningToken();
      const url = signingUrl(event, contractId, token);
      const mail = signingEmail(contract, signer, url, expiresAt);
      const deliver = sequentialDelivery ? deliverContractEmailWithRetry : deliverContractEmail;
      const delivery = await deliver({ to: signer.email, subject: mail.subject, body: mail.body });
      emailDeliveries[signer.role] = delivery;
      const recipient = delivery.to || signer.email;
      if (delivery.state === 'sent') {
        urls[signer.role] = url;
        signers.push({
          role: signer.role,
          name: signer.name,
          email: signer.email,
          order: signer.order,
          ...(signer.viewedAt ? { viewedAt: signer.viewedAt } : {}),
          tokenHash: contractTokenHash(token),
          tokenExpiresAt: expiresAt,
          emailSentTo: recipient,
          emailSentAt: delivery.sentAt || nowIso,
          emailDeliveryState: 'sent',
          ...(delivery.messageId ? { emailMessageId: delivery.messageId } : {}),
        });
        auditEntries.push({
          actorId: staffActor,
          action: resend ? 'resent' : 'sent',
          role: signer.role,
          recipient,
          deliveryState: 'sent',
          ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
          detail: 'Signing link emailed to ' + recipient + (delivery.messageId ? ' (messageId ' + delivery.messageId + ')' : ''),
        });
      } else {
        signers.push({
          role: signer.role,
          name: signer.name,
          email: signer.email,
          order: signer.order,
          ...(signer.viewedAt ? { viewedAt: signer.viewedAt } : {}),
          emailDeliveryState: delivery.state,
          ...(delivery.reason ? { emailReason: delivery.reason } : {}),
        });
        auditEntries.push({
          actorId: staffActor,
          action: 'email-' + delivery.state,
          role: signer.role,
          recipient,
          deliveryState: delivery.state,
          ...(delivery.reason ? { reason: delivery.reason } : {}),
          detail: 'Signing link email ' + delivery.state + ' for ' + recipient + (delivery.reason ? ' (' + delivery.reason + ')' : ''),
        });
      }
    }

    const allEligibleEmailed = signers.filter(signer => eligibleSigners.some(item => item.role === signer.role))
      .every(signer => Boolean(contract.linkOnly ? signer.tokenHash : signer.emailDeliveryState === 'sent' && signer.emailSentTo));
    const failedDelivery = Object.values(emailDeliveries).find((d) => d.state !== 'sent');
    const primaryDelivery = failedDelivery
      || emailDeliveries.sponsor
      || emailDeliveries.counter
      || Object.values(emailDeliveries)[0];
    const nextStatus: ContractStatus = allEligibleEmailed
      ? (contract.status === 'draft' ? 'sent' : contract.status)
      : contract.status;
    const nextSentAt = allEligibleEmailed
      ? (contract.sentAt && resend ? contract.sentAt : (contract.sentAt || nowIso))
      : contract.sentAt;
    const updated = await updateContract(client, contract, {
      status: nextStatus,
      sentAt: nextSentAt,
      signers,
      emailState: primaryDelivery?.state,
      emailReason: failedDelivery?.reason,
      ...(contract.sendInProgressUntil ? { sendInProgressUntil: undefined } : {}),
      ...(sequentialDelivery ? { document: { ...contract.document, signingLinkDays: expiresDays } } : {}),
    }, auditEntries[0]);
    for (const extraAudit of auditEntries.slice(1)) {
      await appendContractAudit(client, contractId, extraAudit);
    }
    if (sequentialDelivery && !contract.sentAt && allEligibleEmailed && eligibleSigners[0].order === 0) {
      const owner = existingSigners[1];
      const notice = await deliverContractEmailWithRetry(initialSigningNotice(contract, eligibleSigners[0], owner));
      await appendContractAudit(client, contractId, {
        actorId: staffActor, action: 'signing-status-notice', role: owner.role, recipient: owner.email,
        deliveryState: notice.state, ...(notice.messageId ? { messageId: notice.messageId } : {}),
        detail: 'First signer’s invitation sent. Status notice: ' + notice.state,
      });
    }
    return json(200, {
      contract: publicContract(updated),
      emailDelivery: primaryDelivery,
      emailDeliveries,
      signingUrls: urls,
    });
  }
  return json(404, { error: 'Not found' });
}

const PREFILL_ERROR = 'Provide the signer name and a valid email (not the countersigner\'s), a value for every element the sender fills, and an item the definition lists for every dropdown given. Elements the signer fills may be left empty.';

/** A contract issued from a definition: a template copy, or a one-off
 * contract that carries its own definition (no template involved). */
const isFormContract = (contract: Record<string, any>) => Boolean(contract.templateId || contract.document?.markdown);

/** The definition of a draft or issued form contract: its own snapshot when
 * it has one, otherwise the template it was copied from. */
async function draftDefinition(client: DynamoDBDocumentClient, contract: Record<string, any>): Promise<{ definition: ContractDefinition; yaml: string } | undefined> {
  if (contract.document?.markdown) {
    const definition = snapshotDefinition(contract.document, contract.signers || []);
    return { definition, yaml: contract.document.definition || '' };
  }
  const template = contract.templateId ? await getContractTemplate(client, contract.templateId) : undefined;
  return template ? { definition: templateDefinition(template), yaml: templateYaml(template) } : undefined;
}

/** Fills a draft with the sender's values and records the signers. */
async function fillDraft(client: DynamoDBDocumentClient, contract: Record<string, any>, definition: ContractDefinition,
  body: Record<string, unknown> | null, actorId: string): Promise<LambdaResponse> {
  const details = body && issueValues(body, definition);
  const countersigner = definitionCountersigner(definition);
  if (!details) return json(400, { error: PREFILL_ERROR });
  if (!countersigner) return json(400, { error: 'The definition needs a countersigner: a parties.countersigner with a literal name and email.' });
  try {
    await renderDefinitionPdf(definition, details);
    const updated = await updateContract(client, contract, {
      studentDetails: details,
      signers: [
        { role: 'external', order: 0, name: details.name, email: details.email },
        { role: 'external-2', order: 1, ...countersigner },
      ],
    }, { actorId, action: 'draft-filled' });
    return json(200, { ...publicContract(updated), studentDetails: details });
  } catch (error) {
    if (error instanceof UnsupportedAgreementText) return json(422, { error: error.message });
    if (contractVersionConflict(error)) return json(409, { error: 'The draft changed. Reload it before trying again.' });
    throw error;
  }
}

/** A one-off contract straight from a definition, no template: creates the
 * draft that carries the definition and fills it with the sender's values. */
async function issueFromDefinition(client: DynamoDBDocumentClient, event: LambdaEvent, body: Record<string, unknown> | null): Promise<LambdaResponse> {
  if (!body) return json(400, { error: 'Invalid JSON' });
  const definition = parseDefinition(body.yaml);
  if (typeof definition === 'string') return json(400, { error: definition });
  const record = await resolveEsignRecord(client, body.recordId);
  if (record && 'statusCode' in record) return record;
  const { title } = compileDefinition(definition);
  const created = await createContract(client, {
    kind: 'document', status: 'draft', signers: [],
    ...(record ? { recordId: record.recordId, recordKind: record.recordKind } : {}),
    document: { title, filename: 'agreement.pdf', alreadySignedBy: [], ownerSigns: true, markdown: true, definition: body.yaml as string },
  }, actor(event));
  return fillDraft(client, created, definition, body, actor(event));
}

function contractVersionConflict(error: unknown) {
  return ['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error).name);
}

async function handleContractTemplate(path: string, method: string, event: LambdaEvent,
  client: DynamoDBDocumentClient, body: Record<string, unknown> | null): Promise<LambdaResponse> {
  const match = path.match(/^\/api\/contracts\/templates\/([a-z0-9][a-z0-9-]{0,99})(\/copy|\/preview)?$/);
  if (!match) return json(404, { error: 'Template route not found' });
  const [, id, action] = match;
  const copy = action === '/copy';
  if (!action && method === 'PUT') {
    if (!body) return json(400, { error: 'Invalid JSON' });
    const template = parseContractTemplate(id, body, actor(event));
    if (typeof template === 'string') return json(400, { error: template });
    try {
      await renderDefinitionPdf(templateDefinition(template), proofValues(templateDefinition(template)));
      await saveContractTemplate(client, template);
    } catch (error) {
      if (error instanceof UnsupportedAgreementText) return json(422, { error: error.message });
      if (contractVersionConflict(error)) return json(409, { error: 'This ID is already in use. Create a new ID for a revised template.' });
      throw error;
    }
    return json(201, { ...template, state: 'ready' });
  }
  const template = await getContractTemplate(client, id);
  if (!template) return json(404, { error: 'Template not found' });
  if (!action && method === 'GET') return json(200, { ...template, state: 'ready' });
  if (action === '/preview' && method === 'POST') {
    // The operator's eyeball pass: render the PDF this template would
    // produce (proof values unless a prefill is given) without issuing
    // anything, so a broken layout is caught before a copy goes out.
    const definition = templateDefinition(template);
    const details = body && Object.keys(body).length ? issueValues(body, definition) : proofValues(definition);
    if (!details) return json(400, { error: PREFILL_ERROR });
    try {
      const bytes = await renderDefinitionPdf(definition, details);
      return pdfResponse(id, bytes, 'preview', 'inline');
    } catch (error) {
      if (error instanceof UnsupportedAgreementText) return json(422, { error: error.message });
      throw error;
    }
  }
  if (!action && method === 'DELETE') {
    try {
      await deleteContractTemplate(client, id);
    } catch (error) {
      if ((error as Error).name === 'ConditionalCheckFailedException') return json(404, { error: 'Template not found' });
      throw error;
    }
    return json(200, { deleted: id });
  }
  if (copy && method === 'POST') {
    const record = await resolveEsignRecord(client, body?.recordId);
    if (record && 'statusCode' in record) return record;
    const created = await createContract(client, {
      kind: 'document', templateId: id, status: 'draft', signers: [],
      ...(record ? { recordId: record.recordId, recordKind: record.recordKind } : {}),
      document: { title: template.title, filename: 'agreement.pdf', alreadySignedBy: [], ownerSigns: true },
    }, actor(event));
    return json(201, publicContract(created));
  }
  return json(405, { error: 'Method not allowed' });
}

interface EsignSigner { name: string; email: string }

/** One to five signers, in signing order. */
export function parseEsignSigners(body: Record<string, unknown>): EsignSigner[] | string {
  const raw = Array.isArray(body.signers) ? body.signers : [];
  if (raw.length < 1 || raw.length > 5) return 'signers must list one to five signers';
  const signers: EsignSigner[] = [];
  for (const item of raw) {
    const entry = (item && typeof item === 'object' && !Array.isArray(item)) ? item as Record<string, unknown> : {};
    if (!validContractEmail(entry.email)) return 'every signer needs a valid email address';
    const email = String(entry.email).trim().toLowerCase();
    if (signers.some((signer) => signer.email === email)) return 'signer ' + email + ' is listed twice';
    signers.push({ email, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 200) : email });
  }
  return signers;
}

const signerRole = (index: number) => (index === 0 ? 'external' : 'external-' + (index + 1)) as ContractSigner['role'];

interface EsignPdf { bytes: Buffer; filename: string; title: string; keyTerms: Record<string, string>; alreadySignedBy: string[]; sow?: boolean; ownerSigns?: boolean }

/** Resolves --record: a deal, organization, contact or tuition agreement. */
export async function resolveEsignRecord(client: DynamoDBDocumentClient, raw: unknown): Promise<{ recordId: string; recordKind: string; tuitionTitle: string } | LambdaResponse | null> {
  if (raw === undefined || raw === null || raw === '') return null;
  const recordId = String(raw);
  if (!ID.test(recordId)) return json(400, { error: 'Invalid recordId' });
  let recordKind = '';
  let tuitionTitle = '';
  for (const kind of ['deal', 'organization', 'contact']) {
    const found = await getCrmRecord(client, kind, recordId);
    if (found && !found.archivedAt) { recordKind = kind; break; }
  }
  if (!recordKind) {
    const agreement = await getTuitionAgreement(client, recordId);
    if (agreement) { recordKind = 'tuition-agreement'; tuitionTitle = String(agreement.title || '').trim(); }
  }
  if (!recordKind) return json(422, { error: 'recordId is not a CRM deal, organization, contact or tuition agreement', code: 'record_not_found' });
  return { recordId, recordKind, tuitionTitle };
}

/**
 * Dry run, or create the signing request for a PDF and mint the signing
 * links. `linkOnly` mints the links without emailing anyone: the caller
 * passes them on. Signers sign one after another in the order listed.
 * There is no endpoint for creating a request from an uploaded PDF: new
 * agreements are issued from Markdown templates (or generated, like the
 * SoW). This issuer remains for the SoW flow and so tests can build
 * already-issued documents whose signing lifecycle is still supported.
 */
export async function createEsignRequest(
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  pdf: EsignPdf,
  signers: EsignSigner[],
  options: { mode: 'dry-run' | 'send' | 'link'; expiresDays: number; record: { recordId: string; recordKind: string } | null },
): Promise<LambdaResponse> {
  let pageCount = 0;
  try { pageCount = (await PDFDocument.load(pdf.bytes, { updateMetadata: false })).getPageCount(); } catch { return json(400, { error: 'The PDF cannot be read (damaged or encrypted)', code: 'unreadable_pdf' }); }
  const sha256 = sha256Hex(pdf.bytes);
  const { title, filename, keyTerms, alreadySignedBy } = pdf;
  const { recordId = '', recordKind = '' } = options.record || {};
  const preview = { title, filename, sha256, sizeBytes: pdf.bytes.length, pages: pageCount, alreadySignedBy, ...(Object.keys(keyTerms).length ? { keyTerms } : {}), signers, ...(recordId ? { recordId, recordKind } : {}) };
  if (options.mode === 'dry-run') {
    return json(200, { dryRun: true, status: 'not-created', document: preview, message: 'Dry run: nothing was created and no email was sent. Send the request with send=true to email ' + signers.map((signer) => signer.email).join(', ') + ' the signing link, or with linkOnly=true to get the links without any email.' });
  }
  const linkOnly = options.mode === 'link';
  const staffActor = actor(event) || 'test-staff';
  const created = await createContract(client, {
    kind: 'document', status: 'draft', ...(recordId ? { recordId, recordKind } : {}), ...(linkOnly ? { linkOnly: true } : {}),
    document: { title, filename, sha256, sizeBytes: pdf.bytes.length, pages: pageCount, alreadySignedBy, ...(Object.keys(keyTerms).length ? { keyTerms } : {}), ...(pdf.sow ? { sow: true } : {}), ...(pdf.ownerSigns ? { ownerSigns: true } : {}) },
    signers: signers.map((signer, index) => ({ role: signerRole(index), name: signer.name, email: signer.email, order: index })),
  }, staffActor);
  const stored = await saveFile(created.id, 'document-source.pdf', pdf.bytes, 'application/pdf');
  const source = { storageProvider: stored.storageProvider, storagePath: stored.storagePath, storageUri: stored.storageUri };
  const withPdf = await updateContract(client, created, { document: { ...(created as any).document, source } });
  // Same send path as sponsor contracts: mints the expiring tokens, emails the
  // links (unless linkOnly), records delivery state and audit events.
  const sendEvent: LambdaEvent = { ...event, httpMethod: 'POST', body: JSON.stringify({ expiresDays: options.expiresDays }) };
  const sent = await handleSponsorContractRoutes('/api/contracts/' + encodeURIComponent(withPdf.id) + '/send', 'POST', sendEvent, client, { skipAuth: true });
  const result = JSON.parse(sent.body);
  if (sent.statusCode !== 200) return sent;
  const links = signers.map((signer, index) => ({
    email: signer.email, name: signer.name, role: signerRole(index),
    link: result.signingUrls?.[signerRole(index)] || null,
    ...(pdf.ownerSigns && !linkOnly && index > 0 ? { waitingForTurn: true } : {}),
  }));
  return json(201, { id: withPdf.id, status: result.contract.status, link: links[0].link, links, ...(linkOnly ? { linkOnly: true } : {}), emailDelivery: result.emailDelivery, contract: result.contract });
}

async function handleSowRequest(body: Record<string, unknown>, event: LambdaEvent, client: DynamoDBDocumentClient, today: string): Promise<LambdaResponse> {
  if (!ID.test(String(body.dealId || ''))) return json(400, { error: 'Invalid dealId' });
  const deal = await getCrmRecord(client, 'deal', String(body.dealId));
  if (!deal || deal.archivedAt) return json(422, { error: 'Invalid deal reference' });
  if (body.send === true && body.linkOnly === true) return json(400, { error: 'Choose send or linkOnly, not both' });
  const overrides: Record<string, string> = {};
  if (body.overrides !== undefined) {
    const raw = body.overrides;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json(400, { error: 'overrides must be an object of field values' });
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name) || typeof value !== 'string' || !value.trim()) return json(400, { error: 'Invalid override ' + name });
      overrides[name] = value.trim();
    }
  }
  const organization = deal.organizationId ? await getCrmRecord(client, 'organization', String(deal.organizationId)) : null;
  const contact = deal.primaryContactId ? await getCrmRecord(client, 'contact', String(deal.primaryContactId)) : null;
  const deliverables = await listDealDeliverables(client, deal.id);
  const vies = organization?.vatId ? await lastViesCheck(client, organization).catch(() => null) : null;
  const invoice = organization
    ? (await scopedDealMoneyFacts(client, today, { organizations: [organization], deals: [deal], deliverables }).catch(() => new Map())).get(deal.id) || null
    : null;
  let signers: EsignSigner[] | string;
  if (body.signers !== undefined) signers = parseEsignSigners(body);
  else {
    const email = Array.isArray(contact?.emails) ? String(contact?.emails[0] || '') : '';
    signers = validContractEmail(email)
      ? [{ email: email.trim().toLowerCase(), name: String(contact?.name || email) }]
      : 'No sponsor signer: pass signers or set a primary contact with an email on the deal';
  }
  if (typeof signers === 'string') return json(400, { error: signers });
  let draft;
  try {
    draft = await draftSow({ deal, organization, contact, deliverables, vies, invoice, overrides, today });
  } catch (error) {
    return json(503, { error: 'The SoW template is unavailable: ' + String((error as Error).message || error), code: 'sow_template_unavailable' });
  }
  const mode = body.linkOnly === true ? 'link' : body.send === true ? 'send' : 'dry-run';
  const summary = { dealId: deal.id, templateRevision: draft.templateRevision, signers, deliverables: draft.deliverables, fields: draft.fields, missing: draft.missing };
  if (mode === 'dry-run') {
    return json(200, { dryRun: true, ...summary, text: draft.text, message: draft.missing.length
      ? 'Dry run: nothing was created. Fill the missing fields with overrides before creating the SoW.'
      : 'Dry run: nothing was created and nobody was contacted. Create it with linkOnly=true (links only) or send=true (DataOps emails the signers), with ownerApproved=true once the owner approved this exact text.' });
  }
  if (draft.missing.length) return json(422, { error: 'The SoW still has unfilled fields: ' + draft.missing.join(', '), code: 'sow_fields_missing', ...summary });
  if (body.ownerApproved !== true) return json(400, { error: 'The owner must approve the exact SoW text first: review the dry run, then pass ownerApproved=true', code: 'owner_approval_required' });
  const expiresDays = Number(body.expiresDays || DEFAULT_TOKEN_TTL_DAYS);
  if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 60) return json(400, { error: 'expiresDays must be a whole number from 1 to 60' });
  const sponsor = draft.fields.SPONSOR_LEGAL_NAME;
  const bytes = Buffer.from(await renderTextPdf('Sponsorship Statement of Work', presignProvider(draft.text, today)));
  return await createEsignRequest(event, client, {
    bytes, filename: 'statement-of-work-' + deal.id.slice(0, 8) + '.pdf', title: ('Statement of Work: ' + sponsor).slice(0, 200),
    keyTerms: {}, alreadySignedBy: [DEFAULT_PRESIGNER], sow: true,
  }, signers, { mode, expiresDays, record: { recordId: deal.id, recordKind: 'deal' } });
}

function orderedSigners(sponsor: ContractSigner, counter: ContractSigner, order: string): ContractSigner[] {
  const sponsorFirst = order !== 'counter-first';
  const first = Object.assign({}, sponsorFirst ? sponsor : counter, { order: 0 });
  const second = Object.assign({}, sponsorFirst ? counter : sponsor, { order: 1 });
  return [first, second];
}

async function resolveSponsorSigner(client: DynamoDBDocumentClient, body: Record<string, unknown>, deal: Record<string, any>): Promise<ContractSigner | string> {
  const raw = (body.sponsorSigner && typeof body.sponsorSigner === 'object' && !Array.isArray(body.sponsorSigner)) ? body.sponsorSigner as Record<string, unknown> : {};
  if (raw.email !== undefined && !validContractEmail(raw.email)) {
    return 'Invalid sponsor signer email';
  }
  let email = validContractEmail(raw.email) ? String(raw.email).trim().toLowerCase() : '';
  let name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '';
  if (deal.primaryContactId) {
    const contact = await getCrmRecord(client, 'contact', String(deal.primaryContactId));
    if (contact && !contact.archivedAt) {
      if (!name && typeof contact.name === 'string') name = contact.name.trim();
      if (!email && Array.isArray(contact.emails)) {
        email = contact.emails.map((item) => String(item || '').trim().toLowerCase()).find((item) => validContractEmail(item)) || '';
      }
    }
  }
  if (!email) return 'No sponsor signer email: pass sponsorSigner.email or set a primary contact with an email on the deal';
  return { role: 'sponsor', name: name || email, email, order: 0 };
}

function counterSignerFromBody(body: Record<string, unknown>): ContractSigner | string {
  const raw = (body.counterSigner && typeof body.counterSigner === 'object' && !Array.isArray(body.counterSigner)) ? body.counterSigner as Record<string, unknown> : {};
  if (raw.email !== undefined && !validContractEmail(raw.email)) {
    return 'Invalid counter signer email';
  }
  const email = validContractEmail(raw.email) ? String(raw.email).trim().toLowerCase()
    : validContractEmail(process.env.DATAOPS_CONTRACT_COUNTERSIGNER_EMAIL) ? String(process.env.DATAOPS_CONTRACT_COUNTERSIGNER_EMAIL).trim().toLowerCase() : 'alexey@datatalks.club';
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : (process.env.DATAOPS_CONTRACT_COUNTERSIGNER_NAME || 'Alexey Grigorev (DataTalks.Club)');
  return { role: 'counter', name, email, order: 1 };
}

async function handleSigningRequest(
  reqPath: string,
  m: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  contractId: string,
  body: Record<string, unknown> | null,
  today = berlinDate(),
  nowDate = new Date(Date.now()),
  browserUserId?: string,
): Promise<LambdaResponse> {
  const ip = requestIp(event);
  const hashedIp = ipHash(ip);
  const limited = await checkContractRateLimit(client, contractId, hashedIp, nowDate);
  if (!limited.allowed) return json(429, { error: 'Too many attempts; try again later', code: 'rate_limited' }, { 'Retry-After': String(limited.retryAfterSeconds) });
  const contract = await getContract(client, contractId);
  if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
  const token = providedToken(event, body);
  const signers: ContractSigner[] = contract.signers;
  const activeHash = contract.document?.review?.sha256 || contract.document?.sha256 || contract.draftPdf?.storagePath || contractId;
  if (reqPath.endsWith('/phone-upload')) {
    const current = pendingSigner(contract);
    const phone = current?.phone;
    if (!current || !phone || !token || !['sent', 'viewed'].includes(contract.status)
      || phone.hash !== contractTokenHash(token) || phone.ink || phone.expires <= nowDate.getTime()
      || phone.documentHash !== activeHash || phone.credential !== current.tokenHash
      || current.tokenUsedAt || current.declinedAt || !(Date.parse(current.tokenExpiresAt || '') > nowDate.getTime())) {
      await recordContractFailedAttempt(client, contractId, hashedIp, nowDate);
      return json(403, { error: 'Request another QR code on the original page.' });
    }
    if (!validInk(body?.ink)) return json(400, { error: 'Please draw your signature again.' });
    const updated = signers.map(s => s === current ? { ...s, phone: { ...phone, ink: body.ink } } : s);
    await updateContract(client, contract, { signers: updated }, { action: 'signature-uploaded', role: current.role, actorId: 'signer:' + current.role });
    return json(200, { uploaded: true });
  }
  const signer = findSignerByToken(contract, token, nowDate);
  const callerEmail = providedSignerEmail(event, body);
  if (!signer || contract.status === 'draft' || (callerEmail && callerEmail !== String(signer.email || '').trim().toLowerCase())) {
    await recordContractFailedAttempt(client, contractId, hashedIp, nowDate);
    return json(403, { error: 'This signing link is invalid or expired', code: 'invalid_signing_token' });
  }
  const ownerSigns = contract.document?.ownerSigns === true;
  const ownerApproval = ownerSigns && signer.role === signers.at(-1)?.role;
  const isApproval = reqPath.endsWith('/approve');
  const isSign = isApproval || reqPath.endsWith('/sign');
  const userAgent = headerValue(event.headers, 'user-agent').slice(0, 300);
  const now = nowDate.toISOString();
  const isView = reqPath.endsWith('/signing');
  if (isView) {
    if (m !== 'GET') return json(405, { error: 'Method not allowed' });
    let current: Record<string, any> = contract;
    if ((contract.status === 'sent' || contract.status === 'viewed') && !signer.viewedAt) {
      const signers = (contract.signers || []).map((item: any) => item.role === signer.role && !item.viewedAt ? Object.assign({}, item, { viewedAt: now }) : item);
      current = await updateContract(
        client,
        contract,
        { status: 'viewed', viewedAt: contract.viewedAt || now, signers },
        { actorId: 'signer:' + signer.role, action: 'viewed', role: signer.role, recipient: signer.emailSentTo || signer.email, ip, userAgent },
      );
    }
    if (query_pdf(event)) {
      // Secondary PDF action: download=1 saves it; without download=1 serves inline.
      // Once complete the signer gets the signed copy with its certificate page.
      const disposition = event.queryStringParameters?.download === '1' ? 'attachment' : 'inline';
      if (current.document?.markdown) {
        // Markdown documents have no frozen source PDF: serve the signed copy,
        // the stored filled review, or a fresh render of the prefill.
        try {
          if (current.signedPdf) return await respondPdf(client, current, 'signed', disposition);
          if (current.document.review) {
            return await respondPdf(client, { ...current, document: { ...current.document, source: current.document.review } }, 'draft', disposition);
          }
          const bytes = await renderDefinitionPdf(snapshotDefinition(current.document, current.signers || []), current.studentDetails);
          return pdfResponse(contractId, bytes, 'draft', disposition);
        } catch { return json(503, { error: 'The document is unavailable', code: 'contract_pdf_unavailable' }); }
      }
      if (current.document?.review && !current.signedPdf) {
        current = { ...current, document: { ...current.document, source: current.document.review } };
      }
      try { return await respondPdf(client, current, current.signedPdf ? 'signed' : 'draft', disposition); }
      catch { return json(503, { error: 'The document is unavailable', code: 'contract_pdf_unavailable' }); }
    }
    if (current.status === 'signed' && current.signedPdf && signer.signedCopyEmailState === 'not_sent'
      && !(signer.signedCopyAttemptAt && nowDate.getTime() - Date.parse(signer.signedCopyAttemptAt) < SIGNED_COPY_RETRY_AFTER_MS)) {
      // The signed copy did not reach this signer when the document completed:
      // opening the page tries again (at most every few minutes).
      try {
        current = await emailSignedCopy(client, current, Buffer.from(await readFile(current.signedPdf)), current.signedPdf.sha256, now, signer.role);
      } catch { /* the page still offers the download */ }
    }
    const extracted = await readAgreementBlocks(current);
    const agreementBlocks = ownerSigns ? extracted.filter(block => block.type !== 'dl'
      || !block.rows.some(([label, value]) => label === 'Signature' && value === 'Signature')
      || !block.rows.some(([label, value]) => label === 'Date' && value === 'Date')) : extracted;
    const template = current.document && !isFormContract(current) && studentTemplate(agreementBlocks, current.document.keyTerms?.option);
    const defaults = !isFormContract(current) && !template && current.document && (ownerSigns || signers.length === 1)
      ? await recipientDefaults(await readFile(current.document.source), ownerSigns) : undefined;
    const form = current.document?.markdown ? compileDefinition(snapshotDefinition(current.document, current.signers || [])) : undefined;
    const markdown = form ? {
      elements: form.elements,
      details: current.document.review?.details || current.studentDetails,
      hash: current.document.review?.sha256,
    } : undefined;
    const pending = pendingSigner(current);
    return json(200, {
      contract: publicContract(current),
      agreementBlocks: form ? form.blocks : (template?.supported ? studentBlocks(agreementBlocks, template, current.document.review?.details) : agreementBlocks),
      ...(markdown && { markdown }),
      ...(template && { student: {
        supported: template.supported, choices: template.choices.map(([option, tuition]: string[]) => ({ option, tuition })),
        details: current.document.review?.details, hash: current.document.review?.sha256,
      } }),
      ...(ownerSigns && { ownerSigns, ownerApproval }),
      ...(defaults && { recipientDetails: {
        details: current.document.review?.details || defaults, hash: current.document.review?.sha256,
      } }),
      phoneAttached: Boolean(signer.phone?.ink && signer.phone.credential === signer.tokenHash && signer.phone.documentHash === activeHash),
      phoneAvailable: !current.linkOnly && signer.emailDeliveryState === 'sent',
      viewer: { role: signer.role, name: signer.name, email: signer.email },
      pendingRole: pending ? pending.role : null,
    });
  }
  if (m !== 'POST') return json(405, { error: 'Method not allowed' });
  if (contract.status === 'signed') return json(409, { error: 'Contract is already signed', code: 'contract_already_signed' });
  if (contract.status === 'declined') return json(409, { error: 'Contract was declined', code: 'contract_declined' });
  if (signer.signedAt || signer.declinedAt || signer.tokenUsedAt) {
    return json(409, { error: 'This signing link has already been used', code: 'signing_token_already_used' });
  }
  const isDecline = reqPath.endsWith('/decline');
  const typedName = typeof body?.typedName === 'string' ? body.typedName.trim().slice(0, 200) : '';
  if (isSign && (!typedName || body?.consent !== true)) {
    return json(400, { error: 'Type your full name and confirm you have read and agree to the agreement', code: 'signature_consent_required' });
  }
  const pending = pendingSigner(contract);
  if (!pending || pending.role !== signer.role) {
    return json(409, { error: 'Signing order: it is not this signer\x27s turn (next: ' + (pending ? pending.role : 'none') + ')', code: 'signer_out_of_order' });
  }
  let ownerInk: ContractSigner['ink'];
  let usedSavedSignature = false;
  if (isSign && (ownerApproval || isApproval)) {
    const user = browserUserId && await getUser(client, browserUserId);
    if (!ownerApproval || !isApproval || !user || user.disabled || user.email.trim().toLowerCase() !== signer.email) {
      return json(403, { error: 'Sign in with the approver’s account to sign.' });
    }
    if (body?.signatureRevision !== undefined) {
      const signature = await savedSignature(client, user.id);
      if (!signature || signature.revision !== body.signatureRevision) {
        return json(409, { error: 'Your saved signature changed. Reload the page or draw a new signature.' });
      }
      ownerInk = signature.ink;
      usedSavedSignature = true;
    } else if (validInk(body?.drawnInk)) {
      ownerInk = body.drawnInk;
    } else {
      return json(400, { error: 'Draw your signature before signing.', code: 'drawn_signature_required' });
    }
  }
  const phone = signer.phone;
  const uploaded = phone?.credential === signer.tokenHash && phone?.documentHash === activeHash ? phone?.ink : undefined;
  if (reqPath.endsWith('/phone-status')) {
    return json(200, { ink: uploaded || null, inkHash: uploaded ? contractTokenHash(JSON.stringify(uploaded)) : null, expired: !phone || phone.expires <= nowDate.getTime() });
  }
  const isStudentDetails = reqPath.endsWith('/student-details');
  const isRecipientDetails = reqPath.endsWith('/recipient-details');
  const isMarkdownDetails = reqPath.endsWith('/markdown-details');
  let recipientReview: ReturnType<typeof recipientFields>;
  if (isSign && contract.templateId && !contract.document?.markdown && !ownerApproval && typedName !== signer.name) {
    return json(400, { error: 'Use the full legal name on the agreement.' });
  }
  if (!isDecline && contract.document && !isFormContract(contract)) {
    const source = await readFile(contract.document.source);
    const blocks = await extractPdfAgreementBlocks(source);
    const template = studentTemplate(blocks, contract.document.keyTerms?.option);
    const defaults = !template && (ownerSigns || signers.length === 1) ? await recipientDefaults(source, ownerSigns) : undefined;
    if (template && !template.supported) return json(409, { error: 'This student agreement needs a corrected document. Contact the sender.' });
    if (isStudentDetails || isRecipientDetails) {
      if ((isStudentDetails ? !template : !defaults) || signers.some(s => s.signedAt)) {
        return json(409, { error: 'Details cannot be changed.' });
      }
      const student = template && studentFields(body?.details, signer.email, template.choices);
      const recipient = defaults && recipientFields(body?.details);
      const details = student || recipient;
      if (!details) return json(400, { error: 'Check the required agreement details.' });
      let bytes: Buffer;
      try {
        bytes = student && template ? await filledStudentPdf(source, student, template.options)
          : await filledRecipientPdf(source, recipient!, ownerSigns);
      } catch {
        return json(422, { error: 'The details do not fit this PDF. Shorten long entries or contact the sender.' });
      }
      const sha256 = sha256Hex(bytes);
      const stored = await saveFile(contract.id, 'agreement-review-' + sha256 + '.pdf', bytes, 'application/pdf');
      const review = { ...stored, details, sha256 };
      await updateContract(client, contract, {
        document: { ...contract.document, review },
        signers: signers.map(({ phone: _phone, ...item }) => item),
      }, { actorId: 'signer:' + signer.role, action: 'details-filled', role: signer.role, detail: 'Review SHA-256 ' + review.sha256 });
      return json(200, { sha256 });
    }
    if ((template || defaults) && (!contract.document.review || body?.reviewHash !== activeHash)) {
      return json(409, { error: 'Please complete your details and review the current PDF before signing.' });
    }
    if (defaults && isSign) {
      recipientReview = recipientFields(contract.document.review?.details);
      if (!recipientReview || (!ownerApproval && typedName !== recipientReview.name)) {
        return json(400, { error: 'Use the full name entered in your agreement details.' });
      }
    }
  }
  if (contract.document?.markdown) {
    if (isMarkdownDetails) {
      if (signers.some(s => s.signedAt)) return json(409, { error: 'Details cannot be changed.' });
      const formDefinition = snapshotDefinition(contract.document, signers);
      const details = signerDetails(body?.details, formDefinition, signer.email, contract.studentDetails);
      if (!details) return json(400, { error: 'Check the required agreement details.' });
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await renderDefinitionPdf(formDefinition, details));
      } catch {
        return json(422, { error: 'The details do not fit this document. Shorten long entries or contact the sender.' });
      }
      const sha256 = sha256Hex(bytes);
      const stored = await saveFile(contract.id, 'agreement-review-' + sha256 + '.pdf', bytes, 'application/pdf');
      const review = { ...stored, details, sha256 };
      await updateContract(client, contract, {
        document: { ...contract.document, review },
        signers: signers.map(({ phone: _phone, ...item }) => item),
      }, { actorId: 'signer:' + signer.role, action: 'details-filled', role: signer.role, detail: 'Review SHA-256 ' + review.sha256 });
      return json(200, { sha256 });
    }
    if (isSign) {
      if (!contract.document.review || body?.reviewHash !== activeHash) {
        return json(409, { error: 'Please complete your details and review the current PDF before signing.' });
      }
      if (!ownerApproval) {
        const reviewDetails = contract.document.review?.details as AgreementValues | undefined;
        if (!reviewDetails || typedName !== reviewDetails.name) {
          return json(400, { error: 'Use the full legal name from your agreement details.' });
        }
      }
    }
  }
  if (isStudentDetails || isRecipientDetails || isMarkdownDetails) return json(409, { error: 'No editable fields for this document.' });
  if (reqPath.endsWith('/phone-link')) {
    const email = body?.emailLink === true;
    if (email && (contract.linkOnly || signer.emailDeliveryState !== 'sent')) return json(403, { error: 'Use the QR code instead.' });
    if (!await reserveRecovery(client, email ? 'phone-mail' : 'phone-qr', token, nowDate)) {
      return json(429, { error: 'Please wait before requesting another phone link.' });
    }
    const base = sponsorDocPortalBaseUrl({ ...event, headers: {} }) + '/contracts/' + encodeURIComponent(contractId);
    const { transfer, url, qr } = await makeTransfer(base, signer.tokenHash!, activeHash, nowDate.getTime());
    await updateContract(client, contract, { signers: signers.map(s => s === signer ? { ...s, phone: transfer } : s) },
      { actorId: 'signer:' + signer.role, action: 'signature-requested', role: signer.role });
    if (email) {
      const delivery = await deliverContractEmail({ to: signer.email, subject: 'Draw your signature on your phone',
        body: 'Open this private link on your phone within 10 minutes to draw your signature. This does not sign the agreement. Return to the original page to review and sign.\n\n' + url });
      if (delivery.state !== 'sent') return json(200, { qr, mailed: false });
    }
    return json(200, { qr, mailed: email });
  }
  if (!isDecline && body?.usePhone && (!uploaded || contractTokenHash(JSON.stringify(uploaded)) !== body.inkHash)) {
    return json(409, { error: 'Review your uploaded signature again.' });
  }
  const drawnInk = isSign && ownerSigns && !ownerApproval ? body?.drawnInk : undefined;
  const ink = ownerInk || (validInk(drawnInk) ? drawnInk : !isDecline && body?.usePhone ? uploaded : undefined);
  if (isSign && ownerSigns && !ownerApproval && !ink) {
    return json(400, { error: 'Draw your signature before signing.', code: 'drawn_signature_required' });
  }
  const withStamp = (item: ContractSigner) => item.role === signer.role
    ? Object.assign({}, item, reqPath.endsWith('/decline')
      ? { declinedAt: now, tokenUsedAt: now, ip, userAgent }
      : { signedAt: now, tokenUsedAt: now, typedName, ip, userAgent, ...(ink ? { ink } : {}) })
    : item;
  const nextSigners = signers.map(withStamp).map(({ phone: _phone, ...item }) => item);
  if (reqPath.endsWith('/decline')) {
    const updated = await updateContract(
      client,
      contract,
      { status: 'declined', declinedAt: now, signers: nextSigners },
      { actorId: 'signer:' + signer.role, action: 'declined', role: signer.role, recipient: signer.emailSentTo || signer.email, ip, userAgent },
    );
    return json(200, { contract: publicContract(updated) });
  }
  const leadTimeError = contract.document ? null : validateContractSigningLeadTime(
    contract.terms,
    today,
    nextSigners,
    (iso) => {
      const ms = Date.parse(iso);
      return Number.isNaN(ms) ? '' : berlinDate(new Date(ms));
    },
  );
  if (leadTimeError) {
    return json(409, { error: leadTimeError, code: 'contract_lead_time_expired' });
  }
  const allSigned = nextSigners.every((item: any) => item.signedAt);
  const signDetail = (usedSavedSignature ? 'Approved using a saved signature. ' : '') + 'Signed by ' + signer.name + ' (' + (signer.emailSentTo || signer.email) + '), typed name "' + typedName + '", confirmed having read and agreed to the document';
  if (!allSigned) {
    const nextStatus = contract.status === 'sent' ? 'viewed' : contract.status;
    const updated = await updateContract(
      client,
      contract,
      { status: nextStatus, signers: nextSigners },
      { actorId: 'signer:' + signer.role, action: 'signed', role: signer.role, recipient: signer.emailSentTo || signer.email, detail: signDetail, ip, userAgent },
    );
    const stillPending = pendingSigner(updated as unknown as ContractRecord);
    if (ownerSigns && stillPending && !contract.linkOnly) {
      try {
        await handleSponsorContractRoutes('/api/contracts/' + encodeURIComponent(contractId) + '/send', 'POST', {
          ...event, headers: {}, body: JSON.stringify({ expiresDays: contract.document?.signingLinkDays || DEFAULT_TOKEN_TTL_DAYS }),
        }, client, { skipAuth: true });
      } catch (error) {
        console.error('Unable to deliver the next signing invitation', { contractId, error });
      }
    }
    return json(200, { contract: publicContract(updated), awaitingRole: stillPending ? stillPending.role : null });
  }
  // Final signature: render the flattened signed PDF with the audit page,
  // store it and keep its SHA-256 on the record for the tamper check.
  const finalSignAudit = {
    actorId: 'signer:' + signer.role,
    action: 'signed',
    role: signer.role,
    recipient: signer.emailSentTo || signer.email,
    detail: signDetail,
    ip,
    userAgent,
  };
  const priorEvents = await listContractAudit(client, contractId);
  const auditEvents: AuditEvent[] = auditEventsOf(priorEvents);
  auditEvents.push({ action: 'signed', at: now, role: signer.role, detail: signDetail, ip, userAgent });
  auditEvents.push({ action: 'completed', at: now, detail: 'All signers have signed; document finalized and hashed' });
  const reviewed = contract.document?.review;
  const isMarkdownDocument = contract.document?.markdown === true;
  const sourceBytes = contract.document && !isMarkdownDocument ? await readFile(reviewed || contract.document.source) : undefined;
  if (!isMarkdownDocument && reviewed && sha256Hex(sourceBytes!) !== reviewed.sha256) return json(409, { error: 'Review document changed.' });
  const firstSignatureDate = nextSigners[0].signedAt || now;
  let prepared = recipientReview && sourceBytes
    ? await signedRecipientPdf(sourceBytes, recipientReview, berlinDate(new Date(firstSignatureDate)),
      ownerInk && { date: berlinDate(nowDate), ink: ownerInk }, nextSigners[0].ink)
    : sourceBytes;
  if (isMarkdownDocument) {
    // The signed PDF renders from the same Markdown source the student saw:
    // submitted values at the field markers, ink at the signature markers,
    // Berlin signing dates at the date markers.
    const byOrder = [...nextSigners].sort((a, b) => a.order - b.order);
    const signatures: MarkdownSignatures = {
      signer: { name: byOrder[0].typedName || byOrder[0].name, ink: byOrder[0].ink, date: berlinDate(new Date(byOrder[0].signedAt || now)) },
      countersigner: { name: byOrder[1].typedName || byOrder[1].name, ink: byOrder[1].ink, date: berlinDate(new Date(byOrder[1].signedAt || now)) },
    };
    prepared = Buffer.from(await renderDefinitionPdf(snapshotDefinition(contract.document!, nextSigners), contract.document!.review.details, signatures));
  }
  const bytes = contract.document
    ? await renderSignedDocumentPdf(prepared!, { contractId, title: contract.document.title, sourceSha256: reviewed?.sha256 || contract.document.sha256, alreadySignedBy: contract.document.alreadySignedBy || [], signers: nextSigners, auditEvents })
    : await renderContractPdf(contract.terms, { contractId, signers: nextSigners, auditEvents });
  const stored = await saveFile(contractId, 'contract-signed.pdf', Buffer.from(bytes), 'application/pdf');
  const signedPdf = { storageProvider: stored.storageProvider, storagePath: stored.storagePath, storageUri: stored.storageUri, sha256: sha256Hex(bytes) };
  await appendContractAudit(client, contractId, finalSignAudit);
  const recordAttachmentId = contract.document && contract.recordId
    ? await attachSignedPdfToRecord(client, contract, Buffer.from(bytes), signedPdf.sha256, nextSigners, auditEvents, now)
    : undefined;
  if (contract.document?.sow && contract.recordKind === 'deal' && recordAttachmentId) {
    await recordSignedSowOnDeal(client, contract, recordAttachmentId, now);
  }
  const updated = await updateContract(
    client,
    contract,
    { status: 'signed' as ContractStatus, signedAt: now, signers: nextSigners, signedPdf, ...(recordAttachmentId ? { recordAttachmentId } : {}) },
    { actorId: 'signer:' + signer.role, action: 'completed', role: signer.role, detail: 'Final PDF stored (sha256 ' + signedPdf.sha256 + ')', ip, userAgent },
  );
  let final: Record<string, any> = updated;
  try { if (!contract.linkOnly) final = await emailSignedCopy(client, updated, Buffer.from(bytes), signedPdf.sha256, now); }
  catch { /* signature stored; the signer's next page view retries the email */ }
  return json(200, { contract: publicContract(final), sha256: signedPdf.sha256 });
}

function signedCopyEmail(contract: Record<string, any>, signer: ContractSigner, sha256: string): { subject: string; body: string } {
  const title = contract.document ? String(contract.document.title) : 'Sponsorship agreement ' + String(contract.terms?.company || '').trim();
  const nextSteps = contract.document?.keyTerms?.nextSteps ? String(contract.document.keyTerms.nextSteps).trim() : '';
  return {
    subject: 'DataTalks.Club - signed copy: ' + title.trim(),
    body: [
      'Hello ' + (signer.name || signer.email) + ',',
      '',
      'Everyone has signed "' + title.trim() + '". The signed copy is attached to this email. Please keep it for your records.',
      ...(nextSteps ? ['', nextSteps] : []),
      '',
      'Questions? Reply to this email or write to alexey@datatalks.club.',
      '',
      'Signed document SHA-256: ' + sha256,
    ].join(String.fromCharCode(10)),
  };
}

/** Wait before a page view retries a signed copy email that failed. */
const SIGNED_COPY_RETRY_AFTER_MS = 5 * 60 * 1000;

/** Emails the signed PDF to every signer once the document is complete (or,
 * with onlyRole, to one signer whose earlier email failed). Each send retries
 * transient failures; the outcome is kept on the signer (signedCopyEmailState)
 * so the signing page tells the truth about it, and written to the audit
 * trail. Best effort: the signature is already stored, so a delivery problem
 * never fails the request. Returns the updated contract. */
async function emailSignedCopy(
  client: DynamoDBDocumentClient,
  contract: Record<string, any>,
  bytes: Buffer,
  sha256: string,
  now: string,
  onlyRole?: string,
): Promise<Record<string, any>> {
  const signers: ContractSigner[] = contract.signers || [];
  const base = contract.document ? String(contract.document.filename || 'agreement').replace(/\.pdf$/i, '') : 'sponsorship-agreement-' + contract.id;
  const filename = base + '-signed.pdf';
  const results = new Map<string, ContractEmailDelivery>();
  for (const item of signers) {
    if (onlyRole && item.role !== onlyRole) continue;
    if (!onlyRole && item.signedCopyEmailState === 'sent') continue;
    const to = String(item.emailSentTo || item.email || '').trim().toLowerCase();
    if (!to || results.has(to)) continue;
    const mail = signedCopyEmail(contract, item, sha256);
    const delivery = await deliverContractEmailWithRetry({ to, subject: mail.subject, body: mail.body, attachments: [{ filename, contentType: 'application/pdf', content: bytes }] });
    results.set(to, delivery);
    await appendContractAudit(client, String(contract.id), {
      actorId: 'system:esign',
      action: delivery.state === 'sent' ? 'signed_copy_sent' : 'signed_copy_not_sent',
      role: item.role,
      recipient: to,
      deliveryState: delivery.state,
      ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
      detail: delivery.state === 'sent'
        ? 'Signed copy emailed to ' + to + (delivery.messageId ? ' (messageId ' + delivery.messageId + ')' : '')
        : 'Signed copy not emailed to ' + to + ': ' + (delivery.reason || delivery.state) + (delivery.message ? ' - ' + delivery.message : ''),
    }).catch(() => undefined);
  }
  if (!results.size) return contract;
  const nextSigners = signers.map((item) => {
    const delivery = results.get(String(item.emailSentTo || item.email || '').trim().toLowerCase());
    if (!delivery) return item;
    return Object.assign({}, item, delivery.state === 'sent'
      ? { signedCopyEmailState: 'sent', signedCopyEmailedAt: delivery.sentAt || now, signedCopyAttemptAt: now }
      : { signedCopyEmailState: 'not_sent', signedCopyAttemptAt: now });
  });
  return await updateContract(client, contract, { signers: nextSigners });
}

/** The signed SoW becomes the deal's SoW document: file, link and Task proof need no manual step. */
async function recordSignedSowOnDeal(client: DynamoDBDocumentClient, contract: Record<string, any>, attachmentId: string, signedAt: string): Promise<void> {
  try {
    const deal = await getCrmRecord(client, 'deal', String(contract.recordId));
    if (!deal) return;
    await updateDealAtomic(client, deal, {
      sowDocument: {
        kind: 'file', attachmentId, contractId: contract.id,
        filename: String(contract.document.filename).replace(/\.pdf$/i, '') + '-signed.pdf',
        recordedBy: 'esign', recordedAt: signedAt,
      },
    }, 'system:esign');
  } catch (error) {
    await appendContractAudit(client, contract.id, { actorId: 'system', action: 'sow-record-failed', detail: 'Signed SoW could not be recorded on deal ' + contract.recordId + ': ' + String((error as Error).message || error).slice(0, 200) });
  }
}

/** Files the signed PDF on the CRM deal or tuition agreement the esign request
 * was made for. Best effort: the signature is already recorded, so a failure
 * here is written to the audit trail instead of failing the signer's request. */
async function attachSignedPdfToRecord(
  client: DynamoDBDocumentClient,
  contract: Record<string, any>,
  bytes: Buffer,
  sha256: string,
  signers: ContractSigner[],
  auditEvents: AuditEvent[],
  signedAt: string,
): Promise<string | undefined> {
  if (contract.recordKind === 'tuition-agreement') {
    return await attachSignedPdfToTuition(client, contract, bytes, sha256, signers, auditEvents, signedAt);
  }
  return await attachSignedPdfToDeal(client, contract, bytes, sha256);
}

async function attachSignedPdfToTuition(
  client: DynamoDBDocumentClient,
  contract: Record<string, any>,
  bytes: Buffer,
  sha256: string,
  signers: ContractSigner[],
  auditEvents: AuditEvent[],
  signedAt: string,
): Promise<string | undefined> {
  const agreement = await getTuitionAgreement(client, String(contract.recordId));
  if (!agreement) return undefined;
  const filename = String(contract.document.filename).replace(/\.pdf$/i, '') + '-signed.pdf';
  const evidenceId = 'esign-' + contract.id;
  try {
    await addTuitionEvidence(client, agreement.id, {
      id: evidenceId,
      sourceKind: 'ESIGN_SIGNED_PDF',
      contractId: contract.id,
      title: String(contract.document.title || filename),
      filename,
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
      sha256,
      checksum: 'sha256:' + sha256,
      alreadySignedBy: contract.document.alreadySignedBy || [],
      signers: signers.map((signer) => ({
        role: signer.role,
        name: signer.name,
        email: signer.email,
        ...(signer.signedAt ? { signedAt: signer.signedAt } : {}),
      })),
      auditTrail: auditEvents,
      signedAt,
      createdAt: signedAt,
      note: 'Signed via esign request ' + contract.id + ' (sha256 ' + sha256 + ')',
    });
    return evidenceId;
  } catch (error) {
    await appendContractAudit(client, contract.id, {
      actorId: 'system',
      action: 'attach-failed',
      detail: 'Signed PDF could not be attached to tuition agreement ' + agreement.id + ': ' + String((error as Error).message || error).slice(0, 200),
    });
    return undefined;
  }
}

async function attachSignedPdfToDeal(client: DynamoDBDocumentClient, contract: Record<string, any>, bytes: Buffer, sha256: string): Promise<string | undefined> {
  const deal = await getCrmRecord(client, 'deal', String(contract.recordId));
  if (!deal) return undefined;
  const filename = String(contract.document.filename).replace(/\.pdf$/i, '') + '-signed.pdf';
  try {
    const location = await saveDealAttachment(deal.id, filename, bytes, 'application/pdf');
    const attachment = await createDealAttachment(client, {
      dealId: deal.id, filename, contentType: 'application/pdf', sizeBytes: bytes.length, checksum: 'sha256:' + sha256,
      storageProvider: location.storageProvider, storagePath: location.storagePath, storageUri: location.storageUri,
      uploadedBy: 'esign', note: 'Signed via esign request ' + contract.id,
    });
    return attachment.id;
  } catch (error) {
    await appendContractAudit(client, contract.id, { actorId: 'system', action: 'attach-failed', detail: 'Signed PDF could not be attached to deal ' + deal.id + ': ' + String((error as Error).message || error).slice(0, 200) });
    return undefined;
  }
}

/** Browser page and static assets required to render the standalone
 * /contracts/:id signing page for an external signer without a session. */
export function isAnonymousSponsorContractAsset(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  if (/^\x2Fcontracts\x2F[^\x2F]+\x2F?$/.test(path)) return true;
  return path === '/src/contract-sign-page.js' || path === '/src/core/guarded-fetch.js' || path === '/src/core/html.js' || path === '/src/surfaces/operations/contract-sign.js'
    || path === '/src/surfaces/operations/contract-sign-markdown.js'
    || path === '/src/styles/contract-sign.css' || path === '/src/dakit/dakit.css' || path.startsWith('/src/dakit/fonts/');
}

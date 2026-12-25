/**
 * Automatic delivery of sponsor content form emails from Orin's mailbox
 * (`orin@datatalks.club`) via Dapier-held Google OAuth tokens.
 *
 * Architecture (DataOps <-> Dapier path):
 * 1. After "prepare / create form" (`POST /api/sponsor-docs`) or an explicit
 *    staff trigger (`POST /api/sponsor-docs/:id/send-email`), DataOps resolves
 *    the sponsor recipient email from the request (`recipientEmail` / `to`) or
 *    the booked sponsor's active CRM contact (`TABLE_SPONSOR_CRM`).
 * 2. DataOps reads the machine credential `personal-scheduler.dapier-api-token`
 *    and exchanges it at `POST https://dapier.dtcdev.click/api/agent/token`
 *    for a short-lived Google access token on Orin's Dapier connection
 *    (`google-calendar-orin` or `DATAOPS_ORIN_GMAIL_CONNECTION_ID`).
 * 3. DataOps verifies that the Dapier connection is bound to
 *    `orin@datatalks.club` before sending, then posts a raw RFC 2822 MIME
 *    message to `POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send`.
 * 4. If no recipient email is known (`state: 'skipped'`), or if the Dapier
 *    connection / `gmail.send` OAuth scope is not yet granted (`state: 'deferred'`),
 *    form creation still succeeds and surfaces the exact blocker in
 *    `doc.emailDelivery`.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';

import {
  DEFAULT_ORIN_GMAIL_CONNECTION_ID,
  isBlockedRecipient,
  OPERATIONS_SENDER,
  OWNER_WORK_EMAIL,
  type OutboxSender,
} from '../identity/operatingIdentities';
import {
  CREDENTIAL_OPERATOR_HINT,
  DAPIER_AGENT,
  DAPIER_BASE_URL,
  readDapierCredential,
} from '../calendar/dapierBroker';
import { listCrmRecords } from '../db/sponsorCrm';
import type { SponsorDocBooking } from './bookingRecipient';
import {
  KnowledgeEmailTemplateError,
  renderNewsletterSponsorEmail,
} from './knowledgeEmailTemplate';
import {
  renderSponsorEmailDraft,
  type SponsorDocTemplateKey,
} from './templates';

export const SPONSOR_DOC_EMAIL_FROM = OPERATIONS_SENDER;
export const SPONSOR_DOC_EMAIL_CC = 'valeriia@datatalks.club';
export { DEFAULT_ORIN_GMAIL_CONNECTION_ID };

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface SponsorDocEmailDelivery {
  state: 'sent' | 'deferred' | 'skipped';
  from: string;
  to?: string;
  cc?: string[];
  recipientName?: string;
  subject: string;
  connectionId?: string;
  messageId?: string;
  taskId?: string;
  templateId?: string;
  templateRevision?: string;
  threadId?: string;
  sentAt?: string;
  reason?: string;
  message?: string;
  /** The advertiser the email named when it was prepared (the booked sponsor, or the owner for an own-course slot). */
  sponsorName?: string;
  /** The booked organization the recipient was derived from, when known. */
  organizationId?: string;
  /** The slot was booked for DataTalks.Club itself when the email was prepared. */
  ownCourse?: boolean;
}

export interface TemplatedEmailDraft {
  subject: string;
  body: string;
  /** The exact text/html alternative. Omit it to derive one from `body`, as every legacy path does. */
  html?: string;
}

export interface SponsorDocEmailDeps {
  fetchImpl?: typeof fetch;
  brokerUrl?: string;
  credential?: string;
  agent?: string;
  connectionId?: string;
}

let emailDeps: SponsorDocEmailDeps = {};

export function setSponsorDocEmailDepsForTests(deps: SponsorDocEmailDeps): void {
  emailDeps = deps;
}

function isNewsletterSponsorTemplate(template: SponsorDocTemplateKey): boolean {
  return (
    template === 'newsletter-main'
    || template === 'newsletter-secondary'
    || template === 'newsletter-standalone'
  );
}

export function isAutoSendEligibleTemplate(template: SponsorDocTemplateKey): boolean {
  return (
    isNewsletterSponsorTemplate(template)
    || template === 'webinar'
    || template === 'workshop'
    || template === 'podcast'
  );
}

function sanitizeHeaderValue(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function escapeEmailHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderEmailParagraph(paragraph: string): string {
  const html = paragraph.split(/(https?:\/\/[^\s<>"']+)/gi).map((part, index) => {
    const escaped = escapeEmailHtml(part);
    return index % 2 === 0 ? escaped : `<a href="${escaped}">${escaped}</a>`;
  }).join('');
  return `<p>${html}</p>`;
}

function encodeMimePart(contentType: 'text/plain' | 'text/html', body: string): string {
  const encoded = Buffer.from(body, 'utf8').toString('base64').match(/.{1,76}/g) ?? [];
  return [
    `Content-Type: ${contentType}; charset="UTF-8"`,
    'Content-Transfer-Encoding: base64',
    '',
    ...encoded,
  ].join('\r\n');
}

export interface MimeAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

function encodeMimeAttachment(file: MimeAttachment): string {
  const filename = sanitizeHeaderValue(file.filename).replace(/["\\]/g, '_');
  const encoded = file.content.toString('base64').match(/.{1,76}/g) ?? [];
  return [
    `Content-Type: ${sanitizeHeaderValue(file.contentType)}; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    ...encoded,
  ].join('\r\n');
}

export function buildRawMimeEmail(input: {
  from: string;
  to: string;
  cc?: string[];
  /** Blind copies: delivered, but named in no header the other recipients see. */
  bcc?: string[];
  subject: string;
  body: string;
  /** The exact text/html alternative; derived from `body` when omitted. */
  html?: string;
  /** Reply-To header, when the approved envelope names one. */
  replyTo?: string;
  /** Continue an existing Gmail thread: the Message-ID of its last message. */
  inReplyTo?: string;
  /** This message's own RFC 5322 Message-ID, so a later read can tell whether Gmail accepted it. */
  messageId?: string;
  /** Files attached after the text/html body (multipart/mixed). */
  attachments?: MimeAttachment[];
}): string {
  const headers: string[] = [
    input.from === OPERATIONS_SENDER ? `From: Orin <${OPERATIONS_SENDER}>` : `From: ${sanitizeHeaderValue(input.from)}`,
    `To: ${sanitizeHeaderValue(input.to)}`,
  ];
  const rawCc = input.cc || [];
  const ccList = rawCc.map((addr) => sanitizeHeaderValue(addr));
  for (const addr of [...ccList, ...(input.bcc || [])]) {
    if (!EMAIL_PATTERN.test(addr)) {
      throw new Error(`Invalid Cc email address: "${addr}"`);
    }
  }
  if (ccList.length > 0) {
    headers.push(`Cc: ${ccList.join(', ')}`);
  }
  const bccList = (input.bcc || []).map((addr) => sanitizeHeaderValue(addr));
  if (bccList.length > 0) {
    headers.push(`Bcc: ${bccList.join(', ')}`);
  }
  const boundary = `dataops-${randomUUID()}`;
  if (input.replyTo) {
    if (!EMAIL_PATTERN.test(input.replyTo)) throw new Error(`Invalid Reply-To email address: "${input.replyTo}"`);
    headers.push(`Reply-To: ${sanitizeHeaderValue(input.replyTo)}`);
  }
  headers.push(
    `Subject: ${sanitizeHeaderValue(input.subject)}`,
    ...(input.inReplyTo
      ? [`In-Reply-To: ${sanitizeHeaderValue(input.inReplyTo)}`, `References: ${sanitizeHeaderValue(input.inReplyTo)}`]
      : []),
    ...(input.messageId ? [`Message-ID: ${sanitizeHeaderValue(input.messageId)}`] : []),
    'MIME-Version: 1.0',
  );
  const attachments = input.attachments || [];
  const mixedBoundary = `dataops-mixed-${randomUUID()}`;
  headers.push(attachments.length
    ? `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`
    : `Content-Type: multipart/alternative; boundary="${boundary}"`);
  // Gmail can hard-wrap text/plain during outbound delivery even when it
  // preserves the original body in Sent. Use HTML for paragraph boundaries.
  const paragraphs = input.body.replace(/\r\n?/g, '\n').trim().split(/\n(?:[ \t]*\n)+/)
    .map(paragraph => paragraph.replace(/[ \t]*\n[ \t]*/g, ' '));
  const alternative = [
    `--${boundary}`,
    encodeMimePart('text/plain', input.html === undefined ? paragraphs.join('\r\n\r\n') : input.body),
    `--${boundary}`,
    encodeMimePart('text/html', input.html ?? paragraphs.map(renderEmailParagraph).join('\r\n')),
    `--${boundary}--`,
  ];
  const message = (attachments.length
    ? [
      ...headers,
      '',
      `--${mixedBoundary}`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      ...alternative,
      ...attachments.flatMap((file) => [`--${mixedBoundary}`, encodeMimeAttachment(file)]),
      `--${mixedBoundary}--`,
      '',
    ]
    : [...headers, '', ...alternative, '']).join('\r\n');
  return Buffer.from(message, 'utf-8').toString('base64url');
}

export async function resolveSponsorDocRecipient(
  client: DynamoDBDocumentClient,
  options: {
    explicitEmail?: string | null;
    explicitName?: string | null;
    organizationId?: string | null;
    sponsorName?: string | null;
  },
): Promise<{ to?: string; recipientName?: string }> {
  const rawExplicit = String(options.explicitEmail || '').trim().toLowerCase();
  const explicitName = String(options.explicitName || '').trim() || undefined;
  if (rawExplicit && EMAIL_PATTERN.test(rawExplicit)) {
    return { to: rawExplicit, recipientName: explicitName };
  }

  const orgIdHint = String(options.organizationId || '').trim();
  const sponsorHint = String(options.sponsorName || '').trim().toLowerCase();
  if (!orgIdHint && !sponsorHint) {
    return { recipientName: explicitName };
  }

  try {
    let targetOrgId = orgIdHint;
    if (!targetOrgId && sponsorHint) {
      const orgs = await listCrmRecords(client, 'organization');
      const matchedOrg = orgs.find(
        (org) =>
          !org.archivedAt
          && String(org.displayName || org.name || '').trim().toLowerCase() === sponsorHint,
      );
      if (matchedOrg) targetOrgId = matchedOrg.id;
    }

    if (targetOrgId) {
      // Only the organization's designated primary contact: an email never
      // goes to whichever contact of the organization happens to come first.
      const contacts = await listCrmRecords(client, 'contact');
      const eligible = contacts.find(
        (c) =>
          c.organizationId === targetOrgId
          && c.primary === true
          && !c.archivedAt
          && c.active !== false
          && Array.isArray(c.emails)
          && c.emails.some((e) => typeof e === 'string' && EMAIL_PATTERN.test(e.trim())),
      );
      if (eligible && Array.isArray(eligible.emails)) {
        const email = eligible.emails
          .map((e) => String(e || '').trim().toLowerCase())
          .find((e) => EMAIL_PATTERN.test(e));
        const contactName = explicitName || String(eligible.name || '').trim() || undefined;
        if (email) {
          return { to: email, recipientName: contactName };
        }
      }
    }
  } catch {
    // Non-fatal if CRM table is unavailable; fall back to skipped state.
  }

  return { recipientName: explicitName };
}

function summarizeGmailError(status: number, bodyText: string, connectionId: string, from: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown; status?: unknown } };
    if (typeof parsed?.error?.message === 'string') {
      detail = parsed.error.message.trim().slice(0, 180);
    }
  } catch {
    // Keep status-only summary when body is not JSON.
  }
  if (status === 403) {
    return (
      `Gmail API returned HTTP 403${detail ? ` (${detail})` : ''}. `
      + `Dapier connection "${connectionId}" (${from}) needs the `
      + `https://www.googleapis.com/auth/gmail.send scope granted and re-consented in Dapier.`
    );
  }
  return `Gmail API returned HTTP ${status}${detail ? `: ${detail}` : ''}.`;
}

function summarizeDapierGmailTokenProblem(status: number, connectionId: string, agent: string): string {
  if (status === 403) {
    return `Dapier denied access to Gmail connection "${connectionId}". Grant agent "${agent}" use access to this connection.`;
  }
  if (status === 401) {
    return 'Dapier rejected the Gmail machine credential. A platform operator must repair the machine credential; Google refresh tokens stay in Dapier.';
  }
  if (status === 404) {
    return `Dapier Gmail connection "${connectionId}" does not exist. Create or select a dedicated Google Gmail connection.`;
  }
  if (status === 409 || status === 502) {
    return `Dapier cannot obtain a Google token for Gmail connection "${connectionId}". Reconnect it in Dapier and verify the Gmail permissions.`;
  }
  return `The Dapier Gmail token broker refused the request (HTTP ${status}).`;
}

const ADDRESS_PATTERN = /[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+/g;

function extractEmails(value: string): string[] {
  return (value.match(ADDRESS_PATTERN) || []).map((item) => item.toLowerCase());
}

/** The thread's subject (as a reply), the Message-ID of its last message, and any Cc addresses on the thread; null when Gmail cannot read it. */
async function readGmailThreadHeaders(
  runFetch: typeof fetch,
  authHeaders: Record<string, string>,
  threadId: string,
): Promise<{ subject: string; messageId: string; cc: string[] } | null> {
  let res: Response;
  try {
    res = await runFetch(
      `${GMAIL_API_BASE}/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=Subject&metadataHeaders=Cc`,
      { method: 'GET', headers: authHeaders, signal: AbortSignal.timeout(10000) },
    );
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const thread = (await res.json().catch(() => null)) as
    | { messages?: Array<{ payload?: { headers?: Array<{ name?: string; value?: string }> } }> }
    | null;
  const messages = thread?.messages || [];
  const header = (index: number, name: string) => messages[index]?.payload?.headers
    ?.find((item) => item.name?.toLowerCase() === name)?.value?.trim() || '';
  const first = header(0, 'subject');
  const messageId = header(messages.length - 1, 'message-id');
  if (!first || !messageId) return null;
  const ccSet = new Set<string>();
  for (let index = 0; index < messages.length; index += 1) {
    for (const addr of extractEmails(header(index, 'cc'))) {
      if (EMAIL_PATTERN.test(addr)) ccSet.add(addr);
    }
  }
  return { subject: /^re:/i.test(first) ? first : `Re: ${first}`, messageId, cc: [...ccSet] };
}

async function verifyGmailAccount(
  runFetch: typeof fetch,
  headers: Record<string, string>,
  providerAccount?: string,
): Promise<string> {
  const account = String(providerAccount || '').trim().toLowerCase();
  if (account) return account;
  const request = { method: 'GET', headers, signal: AbortSignal.timeout(10000) };
  try {
    const profile = await runFetch(`${GMAIL_API_BASE}/profile`, request).catch(() => null);
    if (profile?.ok) {
      const data = (await profile.json()) as { emailAddress?: string };
      return String(data.emailAddress || '').trim().toLowerCase();
    }
    const info = await runFetch(GOOGLE_USERINFO_URL, { ...request, signal: AbortSignal.timeout(10000) });
    if (info.ok) {
      const data = (await info.json()) as { email?: string };
      return String(data.email || '').trim().toLowerCase();
    }
  } catch {
    // The mailbox must be verified before sending or reconciling its messages.
  }
  return '';
}

export async function deliverRenderedEmail(
  client: DynamoDBDocumentClient,
  options: {
    draft: TemplatedEmailDraft;
    recipientEmail?: string | null;
    recipientName?: string | null;
    taskId?: string | null;
    organizationId?: string | null;
    sponsorName?: string | null;
    connectionId?: string | null;
    /** The registered sender selected for an approved outbox item. */
    outboxSender?: OutboxSender & { from: string };
    /** Domain-owned recipients; sponsor content requests keep their default CC. */
    cc?: string[];
    /** Addresses that must be present on the outgoing Cc header; fails pre-send if any cannot be added. */
    requiredCc?: string[];
    /** Reply in this Gmail thread instead of starting a new one; the subject is taken from the thread. */
    threadId?: string;
    /** Blind copies, delivered but hidden from the other recipients. */
    bcc?: string[];
    /** Send `draft.subject` as written on a thread reply instead of the thread's own subject. */
    exactSubject?: boolean;
    /** Send the Cc list exactly as given; never add the owner from the thread's Cc. */
    exactCc?: boolean;
    /** Reply-To header of the approved envelope. */
    replyTo?: string;
    /** The RFC 5322 Message-ID of this message; a later read can then tell whether Gmail accepted it. */
    messageId?: string;
    /** The exact To list, validated here and never resolved through the CRM. */
    recipients?: string[];
    /** Files attached after the body (multipart/mixed). */
    attachments?: MimeAttachment[];
  },
): Promise<SponsorDocEmailDelivery> {
  const from = options.outboxSender?.from ?? SPONSOR_DOC_EMAIL_FROM;
  const expectedAccount = options.outboxSender?.expectedAccount ?? SPONSOR_DOC_EMAIL_FROM;
  const resolvedRecipient = await resolveSponsorDocRecipient(client, {
    explicitEmail: options.recipientEmail,
    explicitName: options.recipientName,
    organizationId: options.organizationId,
    sponsorName: options.sponsorName,
  });

  const subject = options.draft.subject;
  const explicitTo = options.recipients?.map((addr) => sanitizeHeaderValue(addr).toLowerCase());
  if (explicitTo && (explicitTo.length === 0 || explicitTo.some((addr) => !EMAIL_PATTERN.test(addr)))) {
    return {
      state: 'deferred',
      from,
      subject,
      reason: 'invalid_recipient',
      message: 'Every recipient must be a valid email address; no email was sent.',
    };
  }
  const toList = explicitTo ?? (resolvedRecipient.to ? [resolvedRecipient.to] : []);

  if (toList.some((addr) => isBlockedRecipient(addr))) {
    return {
      state: 'skipped',
      from,
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      subject,
      reason: 'blocked_recipient',
      message: `Sponsor form emails are never sent to ${toList.find((addr) => isBlockedRecipient(addr))}; no email was sent.`,
    };
  }

  if (toList.length === 0) {
    return {
      state: 'skipped',
      from,
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      subject,
      reason: 'missing_recipient_email',
      message:
        'No sponsor recipient email on the request or CRM contact. '
        + 'Pass recipientEmail (or add an active contact email on the sponsor organization in CRM) '
        + `to auto-send from ${from}.`,
    };
  }

  const cc = options.cc ?? [SPONSOR_DOC_EMAIL_CC];
  if (!options.taskId?.trim()) {
    return {
      state: 'deferred',
      from,
      to: resolvedRecipient.to,
      ...(cc.length > 0 ? { cc } : {}),
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      subject,
      reason: 'task_required',
      message: 'A linked owning task is required before sending; the email was not sent.',
    };
  }

  const to = toList.join(', ');
  const requiredCc = (options.requiredCc || []).map((addr) => sanitizeHeaderValue(addr).toLowerCase());
  const validateCcList = (list: string[]): string | null => {
    for (const rawAddr of list) {
      const addr = sanitizeHeaderValue(rawAddr);
      if (!EMAIL_PATTERN.test(addr)) return `Invalid Cc email address: "${rawAddr}"`;
      if (isBlockedRecipient(addr)) return `Cc email address is blocked: "${addr}"`;
    }
    const normalized = list.map((addr) => sanitizeHeaderValue(addr).toLowerCase());
    for (const req of requiredCc) {
      if (!req || !EMAIL_PATTERN.test(req)) return `Required Cc email address is invalid: "${req}"`;
      if (isBlockedRecipient(req)) return `Required Cc email address is blocked: "${req}"`;
      if (!normalized.includes(req)) return `Required Cc email address could not be added: "${req}"`;
    }
    return null;
  };
  const preSendCcProblem = validateCcList(cc);
  if (preSendCcProblem) {
    return {
      state: 'deferred',
      from,
      to,
      subject,
      reason: 'invalid_cc',
      message: `${preSendCcProblem}; no email was sent.`,
    };
  }
  const bcc = (options.bcc || []).map((addr) => sanitizeHeaderValue(addr).toLowerCase());
  for (const addr of bcc) {
    const problem = !EMAIL_PATTERN.test(addr)
      ? `Invalid Bcc email address: "${addr}"`
      : isBlockedRecipient(addr) ? `Bcc email address is blocked: "${addr}"` : null;
    if (problem) {
      return { state: 'deferred', from, to, subject, reason: 'invalid_bcc', message: `${problem}; no email was sent.` };
    }
  }

  const explicitConnectionId = (
    options.outboxSender?.connectionId
    || options.connectionId
    || emailDeps.connectionId
    || process.env.DATAOPS_ORIN_GMAIL_CONNECTION_ID
    || DEFAULT_ORIN_GMAIL_CONNECTION_ID
  ).trim();
  const candidateConnectionIds = explicitConnectionId
    ? [explicitConnectionId]
    : [DEFAULT_ORIN_GMAIL_CONNECTION_ID];
  const primaryConnectionId = candidateConnectionIds[0] || DEFAULT_ORIN_GMAIL_CONNECTION_ID;

  const brokerUrl = (emailDeps.brokerUrl || process.env.DAPIER_BASE_URL || DAPIER_BASE_URL).replace(/\/$/, '');
  const agent = emailDeps.agent || DAPIER_AGENT;
  const runFetch = emailDeps.fetchImpl || fetch;

  let credential = emailDeps.credential || process.env.DAPIER_API_TOKEN;
  let credentialProblem: string | undefined;
  if (!credential) {
    const resolved = await readDapierCredential(undefined);
    credential = resolved.credential;
    credentialProblem = resolved.problem;
  }
  if (!credential) {
    const base = credentialProblem || `No Dapier broker credential in this environment. ${CREDENTIAL_OPERATOR_HINT}`;
    return {
      state: 'deferred',
      from,
      to,
      ...(cc.length > 0 ? { cc } : {}),
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      subject,
      connectionId: primaryConnectionId,
      reason: 'missing_dapier_credential',
      message: `${base} (form created; sponsor email auto-send deferred)`,
    };
  }

  let preferredDeferred: SponsorDocEmailDelivery | null = null;

  for (const connectionId of candidateConnectionIds) {
    let tokenRes: Response;
    try {
      tokenRes = await runFetch(`${brokerUrl}/api/agent/token`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ connection_id: connectionId, agent }),
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      return {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'dapier_unreachable',
        message: 'The Dapier token broker could not be reached.',
      };
    }

    if (!tokenRes.ok) {
      const msg = summarizeDapierGmailTokenProblem(tokenRes.status, connectionId, agent);
      const failure: SponsorDocEmailDelivery = {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: `dapier_token_http_${tokenRes.status}`,
        message: msg,
      };
      if (!preferredDeferred) preferredDeferred = failure;
      continue;
    }

    let tokenData: { access_token?: string; provider_account_id?: string; scope?: string };
    try {
      tokenData = (await tokenRes.json()) as { access_token?: string; provider_account_id?: string; scope?: string };
    } catch {
      const failure: SponsorDocEmailDelivery = {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'invalid_broker_json',
        message: 'The Dapier token broker returned an invalid JSON response.',
      };
      if (!preferredDeferred) preferredDeferred = failure;
      continue;
    }

    if (!tokenData.access_token) {
      const failure: SponsorDocEmailDelivery = {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'empty_access_token',
        message: `Dapier connection "${connectionId}" returned no access token.`,
      };
      if (!preferredDeferred) preferredDeferred = failure;
      continue;
    }

    const authHeaders = {
      Authorization: `Bearer ${tokenData.access_token}`,
      'Content-Type': 'application/json',
    };

    const verifiedAccount = await verifyGmailAccount(runFetch, authHeaders, tokenData.provider_account_id);
    if (verifiedAccount && verifiedAccount !== expectedAccount) {
      const failure: SponsorDocEmailDelivery = {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'wrong_sender_identity',
        message: `The expected Gmail account is ${expectedAccount}, but Dapier connection "${connectionId}" is bound to "${verifiedAccount}".`,
      };
      if (!preferredDeferred) preferredDeferred = failure;
      continue;
    }

    if (!verifiedAccount) {
      const failure: SponsorDocEmailDelivery = {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'sender_identity_unverified',
        message: `DataOps could not verify that Dapier connection "${connectionId}" belongs to ${expectedAccount}; no email was sent.`,
      };
      if (!preferredDeferred) preferredDeferred = failure;
      continue;
    }

    let replySubject = subject;
    let inReplyTo: string | undefined;
    let effectiveCc = cc;
    if (options.threadId) {
      const thread = await readGmailThreadHeaders(runFetch, authHeaders, options.threadId);
      if (!thread) {
        return {
          state: 'deferred',
          from,
          to,
          ...(cc.length > 0 ? { cc } : {}),
          subject,
          connectionId,
          reason: 'thread_not_found',
          message: `Gmail thread ${options.threadId} could not be read from ${from}; no email was sent.`,
        };
      }
      replySubject = options.exactSubject ? subject : thread.subject;
      inReplyTo = thread.messageId;
      if (options.cc === undefined) {
        effectiveCc = thread.cc;
      } else {
        const ownerEmail = OWNER_WORK_EMAIL.toLowerCase();
        const hasOwnerOnThread = thread.cc.includes(ownerEmail);
        const hasOwnerInCc = effectiveCc.some((addr) => sanitizeHeaderValue(addr).toLowerCase() === ownerEmail);
        if (hasOwnerOnThread && !hasOwnerInCc && !options.exactCc) {
          effectiveCc = [...effectiveCc, OWNER_WORK_EMAIL];
        }
      }
      const threadCcProblem = validateCcList(effectiveCc);
      if (threadCcProblem) {
        return {
          state: 'deferred',
          from,
          to,
          subject: replySubject,
          connectionId,
          reason: 'invalid_cc',
          message: `${threadCcProblem}; no email was sent.`,
        };
      }
    }
    const raw = buildRawMimeEmail({
      from,
      to,
      cc: effectiveCc,
      subject: replySubject,
      body: options.draft.body,
      html: options.draft.html,
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
      bcc,
      ...(options.messageId ? { messageId: options.messageId } : {}),
      inReplyTo,
      ...(options.attachments?.length ? { attachments: options.attachments } : {}),
    });

    let sendRes: Response;
    try {
      sendRes = await runFetch(`${GMAIL_API_BASE}/messages/send`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ raw, ...(options.threadId ? { threadId: options.threadId } : {}) }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      return {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'gmail_unreachable',
        message: 'Gmail API could not be reached to send the sponsor email.',
      };
    }

    if (!sendRes.ok) {
      const errText = await sendRes.text().catch(() => '');
      const msg = summarizeGmailError(sendRes.status, errText, connectionId, from);
      const failure: SponsorDocEmailDelivery = {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: sendRes.status === 403 ? 'insufficient_gmail_scope' : `gmail_http_${sendRes.status}`,
        message: msg,
      };
      if (!preferredDeferred || preferredDeferred.reason !== 'insufficient_gmail_scope') {
        preferredDeferred = failure;
      }
      continue;
    }

    let sentPayload: { id?: string; threadId?: string } = {};
    try {
      sentPayload = (await sendRes.json()) as { id?: string; threadId?: string };
    } catch {
      // Keep sent state even if response body is minimal.
    }

    if (!sentPayload.id) {
      return {
        state: 'deferred',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
        subject,
        connectionId,
        reason: 'gmail_message_id_missing',
        message: 'Gmail accepted the send but returned no message ID; task evidence was not recorded.',
      };
    }

    return {
      state: 'sent',
      from,
      to,
      ...(effectiveCc.length > 0 ? { cc: effectiveCc } : {}),
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      subject,
      connectionId,
      ...(sentPayload.id ? { messageId: sentPayload.id } : {}),
      ...(sentPayload.threadId ? { threadId: sentPayload.threadId } : {}),
      sentAt: new Date().toISOString(),
    };
  }

  return (
    preferredDeferred || {
      state: 'deferred',
      from,
      to,
      ...(cc.length > 0 ? { cc } : {}),
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      subject,
      connectionId: primaryConnectionId,
      reason: 'dapier_unreachable',
      message: 'The Dapier token broker could not be reached.',
    }
  );
}

/** The explicit recipient if given, else the booking contact; nobody else. */
function resolveBookingRecipient(
  explicitEmail: string | null | undefined,
  explicitName: string | null | undefined,
  booking: SponsorDocBooking,
): { to?: string; recipientName?: string } {
  const email = String(explicitEmail || '').trim().toLowerCase();
  const name = String(explicitName || '').trim() || undefined;
  if (email && EMAIL_PATTERN.test(email)) return { to: email, recipientName: name };
  if (booking.contact) return { to: booking.contact.email, recipientName: name || booking.contact.name };
  return { recipientName: name };
}

/**
 * Who a sponsor document email copies: the owner on podcast emails; the
 * sponsor-document reviewer on sponsor emails unless `ccReviewer` turns it
 * off, and by default not on an own-course slot.
 */
export function sponsorDocEmailCc(
  template: SponsorDocTemplateKey,
  booking?: Pick<SponsorDocBooking, 'ownCourse'> | null,
  ccReviewer?: boolean,
): string[] {
  if (template === 'podcast') return [OWNER_WORK_EMAIL];
  const copyReviewer = ccReviewer ?? !booking?.ownCourse;
  return copyReviewer ? [SPONSOR_DOC_EMAIL_CC] : [];
}

export async function renderSponsorDocEmailDraft(options: {
  template: SponsorDocTemplateKey;
  sponsorName?: string | null;
  publicationDate?: string | null;
  shareUrl: string;
  accessCode: string;
  recipientName?: string | null;
}): Promise<TemplatedEmailDraft & { templateId?: string; templateRevision?: string }> {
  if (isNewsletterSponsorTemplate(options.template)) {
    const rendered = await renderNewsletterSponsorEmail(options);
    return {
      subject: rendered.subject,
      body: rendered.body,
      templateId: rendered.id,
      templateRevision: rendered.revision,
    };
  }
  return renderSponsorEmailDraft(options);
}

export async function deliverSponsorDocEmail(
  client: DynamoDBDocumentClient,
  options: {
    template: SponsorDocTemplateKey;
    sponsorName?: string | null;
    publicationDate?: string | null;
    shareUrl: string;
    accessCode: string;
    recipientEmail?: string | null;
    recipientName?: string | null;
    taskId?: string | null;
    organizationId?: string | null;
    connectionId?: string | null;
    /**
     * The slot's current booking (newsletter documents). When given, the
     * recipient is the booking contact or the explicit one, never another
     * contact of the organization.
     */
    booking?: SponsorDocBooking | null;
    /** Copy the sponsor-document reviewer; defaults to on, off for own-course slots. */
    ccReviewer?: boolean;
  },
): Promise<SponsorDocEmailDelivery> {
  const booking = options.booking || null;
  const resolvedRecipient = booking
    ? resolveBookingRecipient(options.recipientEmail, options.recipientName, booking)
    : await resolveSponsorDocRecipient(client, {
      explicitEmail: options.recipientEmail,
      explicitName: options.recipientName,
      organizationId: options.organizationId,
      sponsorName: options.sponsorName,
    });
  const advertiser = booking?.advertiserName || options.sponsorName || null;
  const cc = sponsorDocEmailCc(options.template, booking, options.ccReviewer);
  const provenance = {
    ...(advertiser ? { sponsorName: advertiser } : {}),
    ...(booking?.organizationId ? { organizationId: booking.organizationId } : {}),
    ...(booking?.ownCourse ? { ownCourse: true } : {}),
  };

  let draft: TemplatedEmailDraft & { templateId?: string; templateRevision?: string };
  try {
    draft = await renderSponsorDocEmailDraft({
      template: options.template,
      sponsorName: advertiser,
      publicationDate: options.publicationDate,
      shareUrl: options.shareUrl,
      accessCode: options.accessCode,
      recipientName: resolvedRecipient.recipientName,
    });
  } catch (error) {
    return {
      state: 'deferred',
      from: SPONSOR_DOC_EMAIL_FROM,
      ...(resolvedRecipient.to ? { to: resolvedRecipient.to, ...(cc.length > 0 ? { cc } : {}) } : {}),
      ...(resolvedRecipient.recipientName ? { recipientName: resolvedRecipient.recipientName } : {}),
      ...provenance,
      subject: '',
      reason: error instanceof KnowledgeEmailTemplateError ? 'knowledge_template_unavailable' : 'template_render_failed',
      message: 'The sponsor email template could not be loaded or rendered; no email was sent.',
    };
  }

  const isPodcast = options.template === 'podcast';
  const delivery = await deliverRenderedEmail(client, {
    draft,
    recipientEmail: resolvedRecipient.to,
    recipientName: resolvedRecipient.recipientName,
    taskId: options.taskId,
    // With a booking the recipient is already settled: no CRM fallback.
    organizationId: booking ? null : options.organizationId,
    sponsorName: booking ? null : options.sponsorName,
    connectionId: options.connectionId,
    cc,
    ...(isPodcast ? { requiredCc: [OWNER_WORK_EMAIL] } : {}),
  });
  return {
    ...delivery,
    ...provenance,
    ...(draft.templateId ? { templateId: draft.templateId } : {}),
    ...(draft.templateRevision ? { templateRevision: draft.templateRevision } : {}),
  };
}

/** Delivery reasons after which Gmail may or may not hold the message: the outbox must reconcile before any retry. */
export const UNKNOWN_GMAIL_RESULT_REASONS: ReadonlySet<string> = new Set([
  'gmail_unreachable',
  'gmail_http_500',
  'gmail_http_502',
  'gmail_http_503',
  'gmail_http_504',
  'gmail_message_id_missing',
]);

export type GmailMessageLookup =
  | { state: 'found'; messageId: string; threadId?: string }
  | { state: 'not_found' }
  | { state: 'unknown'; reason: string };

/**
 * Whether Gmail already holds the message sent with `messageId` (its RFC 5322
 * Message-ID). `not_found` means Gmail answered and holds nothing, so a retry
 * cannot duplicate it; `unknown` means Gmail could not say and nothing may be
 * retried yet.
 */
export async function lookupGmailMessageById(
  options: { messageId: string; outboxSender?: Pick<OutboxSender, 'connectionId' | 'expectedAccount'> },
): Promise<GmailMessageLookup> {
  const messageId = sanitizeHeaderValue(options.messageId);
  if (!messageId) return { state: 'unknown', reason: 'missing_message_id' };
  const { outboxSender } = options;
  const connectionId = outboxSender?.connectionId ?? (
    (emailDeps.connectionId || process.env.DATAOPS_ORIN_GMAIL_CONNECTION_ID || DEFAULT_ORIN_GMAIL_CONNECTION_ID).trim()
    || DEFAULT_ORIN_GMAIL_CONNECTION_ID
  );
  const brokerUrl = (emailDeps.brokerUrl || process.env.DAPIER_BASE_URL || DAPIER_BASE_URL).replace(/\/$/, '');
  const runFetch = emailDeps.fetchImpl || fetch;

  let credential = emailDeps.credential || process.env.DAPIER_API_TOKEN;
  if (!credential) credential = (await readDapierCredential(undefined)).credential;
  if (!credential) return { state: 'unknown', reason: 'missing_dapier_credential' };

  let tokenRes: Response;
  try {
    tokenRes = await runFetch(`${brokerUrl}/api/agent/token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connection_id: connectionId, agent: emailDeps.agent || DAPIER_AGENT }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return { state: 'unknown', reason: 'dapier_unreachable' };
  }
  if (!tokenRes.ok) {
    const reason = outboxSender
      ? summarizeDapierGmailTokenProblem(tokenRes.status, connectionId, emailDeps.agent || DAPIER_AGENT)
      : `dapier_token_http_${tokenRes.status}`;
    return { state: 'unknown', reason };
  }
  const tokenData = (await tokenRes.json().catch(() => null)) as { access_token?: string; provider_account_id?: string } | null;
  if (!tokenData?.access_token) return { state: 'unknown', reason: 'empty_access_token' };

  const headers = { Authorization: `Bearer ${tokenData.access_token}` };
  if (outboxSender) {
    const account = await verifyGmailAccount(runFetch, headers, tokenData.provider_account_id);
    if (account !== outboxSender.expectedAccount) {
      return { state: 'unknown', reason: `Dapier connection "${connectionId}" could not be verified as ${outboxSender.expectedAccount}` };
    }
  }

  let res: Response;
  try {
    res = await runFetch(`${GMAIL_API_BASE}/messages?q=${encodeURIComponent(`rfc822msgid:${messageId}`)}&maxResults=1`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return { state: 'unknown', reason: 'gmail_unreachable' };
  }
  if (!res.ok) return { state: 'unknown', reason: `gmail_http_${res.status}` };
  const payload = (await res.json().catch(() => null)) as { messages?: Array<{ id?: string; threadId?: string }> } | null;
  if (!payload || !Array.isArray(payload.messages)) return { state: 'unknown', reason: 'invalid_broker_json' };
  const match = payload.messages.find((message) => typeof message?.id === 'string' && message.id);
  return match
    ? { state: 'found', messageId: match.id!, ...(match.threadId ? { threadId: match.threadId } : {}) }
    : { state: 'not_found' };
}

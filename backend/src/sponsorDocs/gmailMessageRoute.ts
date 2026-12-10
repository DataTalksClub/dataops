/**
 * Read the route (To, Cc, sender, thread) of a message Orin already sent, so a
 * booking whose `email-sponsor` was sent before routes were recorded can adopt
 * it. Uses the same Dapier-held Orin Gmail connection as the sends.
 */
import type { SponsorEmailRoute } from '../db/newsletterIssues';
import { getDapierAccessToken } from '../calendar/dapierBroker';
import { DEFAULT_ORIN_GMAIL_CONNECTION_ID, SPONSOR_DOC_EMAIL_FROM } from './emailDelivery';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const ADDRESS = /[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+/g;

export class GmailMessageRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailMessageRouteError';
  }
}

const addresses = (value: string): string[] => (value.match(ADDRESS) || []).map((item) => item.toLowerCase());

export interface GmailMessageHeaders {
  threadId: string;
  from: string;
  to: string[];
  cc: string[];
}

/** From, To, Cc and thread of one message in Orin's mailbox (sent or received). */
export async function readOrinMessageHeaders(
  messageId: string,
  deps: { fetchImpl?: typeof fetch; credential?: string } = {},
): Promise<GmailMessageHeaders> {
  const runFetch = deps.fetchImpl || fetch;
  const connectionId = (process.env.DATAOPS_ORIN_GMAIL_CONNECTION_ID || DEFAULT_ORIN_GMAIL_CONNECTION_ID).trim();
  const token = await getDapierAccessToken(connectionId, deps);
  if (!token.ok) {
    if (token.reason === 'missing_dapier_credential') throw new GmailMessageRouteError(token.message);
    if (token.reason === 'dapier_token_http_404') {
      throw new GmailMessageRouteError(
        `Dapier has no connection "${connectionId}" for ${SPONSOR_DOC_EMAIL_FROM}. Expected the Dapier connection holding that account's Gmail `
        + `(default "${DEFAULT_ORIN_GMAIL_CONNECTION_ID}"); set DATAOPS_ORIN_GMAIL_CONNECTION_ID to the right connection id.`,
      );
    }
    if (token.reason === 'dapier_unreachable' || 'status' in token) {
      throw new GmailMessageRouteError(`The Dapier broker refused the Gmail token for connection "${connectionId}" (${SPONSOR_DOC_EMAIL_FROM}) (HTTP ${'status' in token ? token.status : 'unreachable'}).`);
    }
    throw new GmailMessageRouteError(`Dapier connection "${connectionId}" returned no access token.`);
  }
  if (token.providerAccountId.toLowerCase() !== SPONSOR_DOC_EMAIL_FROM) {
    throw new GmailMessageRouteError(`Dapier connection "${connectionId}" is not verified as ${SPONSOR_DOC_EMAIL_FROM}.`);
  }
  const res = await runFetch(
    `${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc`,
    { headers: { Authorization: `Bearer ${token.accessToken}` }, signal: AbortSignal.timeout(10000) },
  ).catch(() => null);
  if (!res?.ok) throw new GmailMessageRouteError(`Gmail message ${messageId} could not be read from ${SPONSOR_DOC_EMAIL_FROM} (HTTP ${res?.status ?? 'unreachable'}).`);
  const message = (await res.json().catch(() => ({}))) as { threadId?: string; payload?: { headers?: Array<{ name?: string; value?: string }> } };
  const header = (name: string) => message.payload?.headers?.find((item) => item.name?.toLowerCase() === name)?.value || '';
  return { threadId: message.threadId || '', from: addresses(header('from'))[0] || '', to: addresses(header('to')), cc: addresses(header('cc')) };
}

export async function resolveGmailMessageRoute(
  messageId: string,
  deps: { fetchImpl?: typeof fetch; credential?: string } = {},
): Promise<SponsorEmailRoute> {
  const message = await readOrinMessageHeaders(messageId, deps);
  const [to] = message.to;
  if (message.from !== SPONSOR_DOC_EMAIL_FROM) throw new GmailMessageRouteError(`Gmail message ${messageId} was sent from ${message.from || 'an unknown sender'}, not ${SPONSOR_DOC_EMAIL_FROM}.`);
  if (!to || !message.threadId) throw new GmailMessageRouteError(`Gmail message ${messageId} has no recipient or thread id.`);
  return { to, cc: message.cc, sender: message.from, threadRef: message.threadId };
}

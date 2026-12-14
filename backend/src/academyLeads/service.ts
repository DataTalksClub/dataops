import { websiteItems } from './websiteReport';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

export interface AcademyLead {
  created_at: string;
  updated_at: string;
  email: string;
  track: string;
  source: string;
  confirmed: boolean;
  confirmed_at: string;
  name: string;
  sessions: string[];
  status: string;
  berlin_germany: string;
  bildungsgutschein: string;
  payment_plan: string;
  track_interest: string;
  years_dev: string;
  based_in: string;
  free_text: string;
  academy_optin: string;
  session: string;
  qr_sessions: string[];
  unsubscribed: boolean;
  emails_sent: string[];
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
  utm_term: string;
  last_utm_source: string;
  last_utm_medium: string;
  last_utm_campaign: string;
  last_utm_content: string;
  last_utm_term: string;
  referrer: string;
  page: string;
  lang: string;
  consent_version: string;
  is_test: boolean;
  submissions: number;
  answers: Record<string, string>;
}

export interface AcademyUtmBucket {
  utm_source: string;
  utm_content: string;
  agentic: number;
  ai: number;
  other: number;
  total: number;
  interest: Record<string, number>;
}

export type AcademyLeadStatus = 'confirmed' | 'pending' | 'all';

export interface AcademyLeadsSummary {
  total: number;
  pendingCount: number;
  testCount: number;
  byTrack: Record<string, number>;
  firstChoice: {
    'agentic only': number;
    'AI only': number;
    both: number;
  };
  byUtm: AcademyUtmBucket[];
  /** layoff_proof leads by their stated track of interest (agentic, ai, both, not_sure, unspecified). */
  byTrackInterest: Record<string, number>;
  /** layoff_proof leads by registered session (session-1..3). */
  bySession: Record<string, number>;
  /** "Get the recording and materials" QR form leads by session. */
  byQrSession: Record<string, number>;
}

export interface AcademyLeadsResponse {
  leads: AcademyLead[];
  summary: AcademyLeadsSummary;
}

type RawItem = Record<string, unknown>;

let cachedCreds: {
  roleArn: string;
  region: string;
  expiresAt: number;
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
} | null = null;

async function assumeReaderCredentials(roleArn: string, region: string) {
  const now = Date.now();
  if (
    cachedCreds &&
    cachedCreds.roleArn === roleArn &&
    cachedCreds.region === region &&
    cachedCreds.expiresAt - now > 60_000
  ) {
    return cachedCreds.credentials;
  }
  const sts = new STSClient({ region });
  const res = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: 'dataops-academy-leads-read',
    }),
  );
  const c = res.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
    throw new Error('STS AssumeRole for academy-signups returned incomplete credentials');
  }
  const credentials = {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretAccessKey,
    sessionToken: c.SessionToken,
  };
  cachedCreds = {
    roleArn,
    region,
    expiresAt: c.Expiration ? c.Expiration.getTime() : now + 15 * 60_000,
    credentials,
  };
  return credentials;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asStringList(v: unknown): string[] {
  const list = v instanceof Set ? Array.from(v) : Array.isArray(v) ? v : [];
  return list.filter((x): x is string => typeof x === 'string').sort();
}

function asMap(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

export function normalizeAcademyLead(item: RawItem): AcademyLead {
  const firstUtm = asMap(item.first_utm);
  const lastUtm = asMap(item.last_utm);
  const answers = asMap(item.answers) ?? {};
  const utm = (key: string) => (firstUtm ? firstUtm[key] || '' : asString(item[key]));
  const lastUtmVal = (key: string) => (lastUtm ? lastUtm[key] || '' : asString(item[`last_${key}`]));
  const sk = asString(item.sk);
  const source = asString(item.source) || (sk.startsWith('SOURCE#') ? sk.slice(7) : 'shortlist');
  const sessions = Array.isArray(item.sessions)
    ? item.sessions.filter((s): s is string => typeof s === 'string')
    : [];

  const status = asString(item.status);
  const confirmed = typeof item.confirmed === 'boolean' ? item.confirmed : status !== 'pending';

  return {
    created_at: asString(item.created_at),
    updated_at: asString(item.updated_at),
    email: asString(item.email),
    track: asString(item.track),
    source,
    confirmed,
    confirmed_at: asString(item.confirmed_at),
    name: asString(item.name),
    sessions,
    status,
    berlin_germany: asString(item.berlin_germany),
    bildungsgutschein: asString(item.bildungsgutschein),
    payment_plan: asString(item.payment_plan),
    track_interest: asString(item.track_interest),
    years_dev: asString(item.years_dev),
    based_in: asString(item.based_in),
    free_text: asString(item.free_text),
    academy_optin: asString(item.academy_optin),
    session: asString(item.session),
    qr_sessions: asStringList(item.qr_sessions),
    unsubscribed: item.unsubscribed === true,
    emails_sent: asStringList(item.emails_sent),
    utm_source: utm('utm_source'),
    utm_medium: utm('utm_medium'),
    utm_campaign: utm('utm_campaign'),
    utm_content: utm('utm_content'),
    utm_term: utm('utm_term'),
    last_utm_source: lastUtmVal('utm_source'),
    last_utm_medium: lastUtmVal('utm_medium'),
    last_utm_campaign: lastUtmVal('utm_campaign'),
    last_utm_content: lastUtmVal('utm_content'),
    last_utm_term: lastUtmVal('utm_term'),
    referrer: asString(item.referrer),
    page: asString(item.page),
    lang: asString(item.lang),
    consent_version: asString(item.consent_version),
    is_test: item.is_test === true,
    submissions: typeof item.submissions === 'number' ? item.submissions : Number(item.submissions) || 1,
    answers,
  };
}

export function summarizeAcademyLeads(leads: AcademyLead[], testCount: number, pendingCount = 0): AcademyLeadsSummary {
  const byTrack: Record<string, number> = {
    'agentic-engineering': 0,
    'ai-engineering': 0,
  };
  const byEmail = new Map<string, Set<string>>();
  const utmBuckets = new Map<string, AcademyUtmBucket>();

  const byTrackInterest: Record<string, number> = {};
  const bySession: Record<string, number> = {};
  const byQrSession: Record<string, number> = {};

  for (const lead of leads) {
    if (lead.track) byTrack[lead.track] = (byTrack[lead.track] || 0) + 1;
    if (lead.source === 'layoff_proof') {
      const interest = lead.track_interest || 'unspecified';
      byTrackInterest[interest] = (byTrackInterest[interest] || 0) + 1;
      for (const sid of lead.sessions) bySession[sid] = (bySession[sid] || 0) + 1;
      for (const sid of lead.qr_sessions) byQrSession[sid] = (byQrSession[sid] || 0) + 1;
    }
    let tracks = byEmail.get(lead.email);
    if (!tracks) {
      tracks = new Set<string>();
      byEmail.set(lead.email, tracks);
    }
    tracks.add(lead.track);

    const src = lead.utm_source || '-';
    const content = lead.utm_content || '-';
    const key = `${src}\u0000${content}`;
    let bucket = utmBuckets.get(key);
    if (!bucket) {
      bucket = { utm_source: src, utm_content: content, agentic: 0, ai: 0, other: 0, total: 0, interest: {} };
      utmBuckets.set(key, bucket);
    }
    if (lead.track === 'agentic-engineering') bucket.agentic += 1;
    else if (lead.track === 'ai-engineering') bucket.ai += 1;
    else bucket.other += 1;
    bucket.total += 1;
    if (lead.source === 'layoff_proof') {
      const interest = lead.track_interest || 'unspecified';
      bucket.interest[interest] = (bucket.interest[interest] || 0) + 1;
    }
  }

  const firstChoice = { 'agentic only': 0, 'AI only': 0, both: 0 };
  for (const tracks of byEmail.values()) {
    const hasAgentic = tracks.has('agentic-engineering');
    const hasAi = tracks.has('ai-engineering');
    if (hasAgentic && hasAi) firstChoice.both += 1;
    else if (hasAgentic) firstChoice['agentic only'] += 1;
    else if (hasAi) firstChoice['AI only'] += 1;
  }

  const byUtm = Array.from(utmBuckets.values()).sort(
    (a, b) => b.total - a.total || a.utm_source.localeCompare(b.utm_source) || a.utm_content.localeCompare(b.utm_content),
  );

  return {
    total: leads.length,
    pendingCount,
    testCount,
    byTrack,
    firstChoice,
    byUtm,
    byTrackInterest,
    bySession,
    byQrSession,
  };
}

export async function scanAcademySignups(options?: {
  prefix?: string;
  tableName?: string;
  region?: string;
  roleArn?: string;
  client?: DynamoDBDocumentClient;
}): Promise<RawItem[]> {
  const tableName = options?.tableName || process.env.ACADEMY_SIGNUPS_TABLE || 'academy-signups';
  const region = options?.region || process.env.ACADEMY_SIGNUPS_REGION || 'eu-west-1';
  const roleArn = options?.roleArn ?? (process.env.ACADEMY_SIGNUPS_READER_ROLE_ARN || '');

  let docClient = options?.client;
  if (!docClient) {
    const credentials = roleArn ? await assumeReaderCredentials(roleArn, region) : undefined;
    const raw = new DynamoDBClient({ region, ...(credentials ? { credentials } : {}) });
    docClient = DynamoDBDocumentClient.from(raw);
  }

  const items: RawItem[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: 'begins_with(pk, :p)',
        ExpressionAttributeValues: { ':p': options?.prefix || 'SIGNUP#' },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );
    if (page.Items) items.push(...(page.Items as RawItem[]));
    exclusiveStartKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  // Rows the website holds since the Django cutover (not in DynamoDB); injected clients are tests.
  if (!options?.client) items.push(...(await websiteItems(options?.prefix || 'SIGNUP#')));
  return items;
}

export async function listAcademyLeads(options?: {
  includeTests?: boolean;
  track?: string;
  source?: string;
  status?: AcademyLeadStatus;
  scanItems?: () => Promise<RawItem[]>;
}): Promise<AcademyLeadsResponse> {
  const rawItems = await (options?.scanItems ? options.scanItems() : scanAcademySignups());
  const normalized = rawItems.map(normalizeAcademyLead);
  const testCount = normalized.filter((l) => l.is_test).length;
  const includeTests = options?.includeTests === true;
  const trackFilter = options?.track?.trim() || '';
  const sourceFilter = options?.source?.trim() || '';
  const statusFilter: AcademyLeadStatus =
    options?.status === 'pending' || options?.status === 'all' ? options.status : 'confirmed';

  const baseFiltered = normalized.filter(
    (l) =>
      (includeTests || !l.is_test) &&
      (!trackFilter || l.track === trackFilter) &&
      (!sourceFilter || l.source === sourceFilter),
  );
  const pendingCount = baseFiltered.filter((l) => !l.confirmed).length;

  const leads = baseFiltered
    .filter((l) => {
      if (statusFilter === 'confirmed') return l.confirmed;
      if (statusFilter === 'pending') return !l.confirmed;
      return true;
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));

  return {
    leads,
    summary: summarizeAcademyLeads(leads, testCount, pendingCount),
  };
}

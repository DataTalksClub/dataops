/**
 * Academy rows held by the website (datatalks.club), read through its admin
 * API (`GET /api/v1/admin/academy/report`, scope `academy.report`).
 *
 * Since the 6 Dec 2026 Django cutover the Academy page-view beacon and the
 * signup forms write to the website's database, not to the DynamoDB
 * `academy-signups` table, so the DynamoDB scan alone stops at 5 Dec.  The
 * report is aggregates only (daily counts, never an address); this module maps
 * it onto the DynamoDB item shapes the Academy views already read: `PV#<day>`
 * counters and lead-shaped signup items.  Without ACADEMY_WEBSITE_REPORT_TOKEN
 * nothing is read and the DynamoDB rows are returned unchanged.
 */

type RawItem = Record<string, unknown>;

interface ReportPageview {
  date: string;
  page: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
  count: number;
}

interface ReportSignup {
  date: string;
  kind: string;
  program: string;
  origin: string;
  is_test: boolean;
  signups: number;
  confirmed: number;
}

export interface WebsiteReport {
  pageviews: ReportPageview[];
  signups: ReportSignup[];
}

const DEFAULT_URL = 'https://datatalks.club/api/v1/admin/academy/report';
/** Rows the retired signup backend wrote and the import moved over; DynamoDB already has them. */
const IMPORTED_ORIGIN = 'academy-backend';

export function pageviewItems(report: WebsiteReport): RawItem[] {
  return report.pageviews.map((r) => ({
    pk: `PV#${r.date}`,
    sk: [r.page, r.utm_source, r.utm_medium, r.utm_campaign, r.utm_content].join('|'),
    count: r.count,
  }));
}

/** One lead-shaped item per signup so the per-track/source counts match the DynamoDB ones. */
export function signupItems(report: WebsiteReport): RawItem[] {
  const items: RawItem[] = [];
  for (const row of report.signups) {
    if (row.origin === IMPORTED_ORIGIN) continue;
    const source =
      row.kind === 'syllabus' ? `syllabus-${row.program}` : row.kind === 'recording' ? 'layoff_proof' : '';
    for (let i = 0; i < row.signups; i += 1) {
      const confirmed = i < row.confirmed;
      items.push({
        pk: `SIGNUP#website-${row.date}-${row.kind}-${row.program}-${row.is_test ? 't' : 'r'}-${i}`,
        sk: source ? `SOURCE#${source}` : 'SOURCE#shortlist',
        created_at: `${row.date}T12:00:00+00:00`,
        track: row.program,
        ...(source ? { source } : {}),
        confirmed,
        is_test: row.is_test,
      });
    }
  }
  return items;
}

export async function fetchWebsiteReport(
  options: { fetchImpl?: typeof fetch; token?: string; url?: string } = {},
): Promise<WebsiteReport | null> {
  const token = options.token ?? process.env.ACADEMY_WEBSITE_REPORT_TOKEN ?? '';
  if (!token) return null;
  const url = options.url || process.env.ACADEMY_WEBSITE_REPORT_URL || DEFAULT_URL;
  const response = await (options.fetchImpl || fetch)(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`Academy website report failed: HTTP ${response.status}`);
  const data = (await response.json()) as Partial<WebsiteReport>;
  return { pageviews: data.pageviews ?? [], signups: data.signups ?? [] };
}

/** The website's items for the scan prefix (`PV#` or the default `SIGNUP#`). */
export async function websiteItems(prefix: string, options?: Parameters<typeof fetchWebsiteReport>[0]): Promise<RawItem[]> {
  const report = await fetchWebsiteReport(options);
  if (!report) return [];
  return prefix === 'PV#' ? pageviewItems(report) : signupItems(report);
}

/**
 * Short-lead Statement of Work, generated from the knowledge template
 * `template.sales.sponsorship.lightweight-binding-sponsorship-sow`.
 *
 * The template's own text is the agreement: DataOps only fills its
 * [BRACKETED] fields from the deal (sponsor, deliverables with their planned
 * dates, fee, existing invoice) and a one-off override list. Unlike the
 * sponsor contract generator it adds no minimum lead time and no fixed
 * cancellation or "first deliverable one month after signing" wording, so a
 * post due in a day or a week can be signed the same day.
 */
import { loadKnowledgeEmailTemplate } from '../sponsorDocs/knowledgeEmailTemplate';
import { OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import type { CrmRecord } from '../db/sponsorCrm';

export const SOW_TEMPLATE_ID = 'template.sales.sponsorship.lightweight-binding-sponsorship-sow';
const PLACEHOLDER = /\[([A-Z][A-Z0-9_]*)\]/g;
const DELIVERABLE_LINE = /^- \[DELIVERABLE_\d+\]\s*$/;
const AUTHOR_NOTE_LINE = /^\[Add or remove .*\]\s*$/;
const MAX_FIELD = 500;

export interface SowInputs {
  deal: CrmRecord;
  organization: CrmRecord | null;
  contact: CrmRecord | null;
  deliverables: CrmRecord[];
  /** Check by VAT ID: the legal name and address the sponsor is registered under. */
  vies?: { name?: string; address?: string } | null;
  invoice?: { invoiceNumber?: string; issuedOn?: string; dueOn?: string; amountDue?: string; currency?: string } | null;
  overrides?: Record<string, string>;
  today: string;
}

export interface SowDraft {
  templateRevision: string;
  text: string;
  fields: Record<string, string>;
  deliverables: string[];
  /** Placeholders no source filled: the SoW cannot be created until each is given with --set. */
  missing: string[];
}

/** The agreement text inside the template's fenced ```text block. */
export function sowTemplateBody(markdown: string): string {
  const block = /^```text\s*\r?\n([\s\S]*?)\r?\n```/m.exec(markdown);
  if (!block) throw new Error('The SoW template has no text block');
  return block[1].trim();
}

const oneLine = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_FIELD);

function deliverableLine(item: CrmRecord): string {
  const name = oneLine(item.title || item.contentType || item.channel || 'Deliverable');
  const date = typeof item.plannedPublicationDate === 'string' && item.plannedPublicationDate ? ` - planned ${item.plannedPublicationDate}` : '';
  return `${name}${date}`;
}

function sowFields(input: SowInputs): { fields: Record<string, string>; deliverables: string[] } {
  const { deal, organization, contact, vies, invoice, overrides = {} } = input;
  const live = input.deliverables.filter((item) => !item.archivedAt && !item.withdrawnAt && item.active !== false);
  const deliverables = overrides.DELIVERABLES
    ? overrides.DELIVERABLES.split(';').map(oneLine).filter(Boolean)
    : live.sort((a, b) => String(a.plannedPublicationDate || '9999').localeCompare(String(b.plannedPublicationDate || '9999')) || deliverableLine(a).localeCompare(deliverableLine(b))).map(deliverableLine);
  const contactEmail = Array.isArray(contact?.emails) ? String(contact?.emails[0] || '') : '';
  const amount = typeof deal.amountEur === 'number' ? deal.amountEur.toFixed(2) : invoice?.amountDue || '';
  const guesses: Record<string, string> = {
    PROVIDER_CONTACT_EMAIL: OWNER_WORK_EMAIL,
    SPONSOR_LEGAL_NAME: oneLine(vies?.name || organization?.legalName || organization?.displayName),
    SPONSOR_ADDRESS: oneLine(vies?.address || organization?.address),
    SPONSOR_COUNTRY: oneLine(organization?.country),
    SPONSOR_BILLING_EMAIL: oneLine(organization?.billingEmail || contactEmail),
    SPONSOR_CAMPAIGN_CONTACT: oneLine([contact?.name, contactEmail && `<${contactEmail}>`].filter(Boolean).join(' ')),
    PACKAGE_NAME: oneLine(deal.title || (deliverables.length ? `Sponsored posts (${deliverables.length})` : '')),
    AGREEMENT_DATE: oneLine(deal.agreementDate || input.today),
    FEE_AMOUNT: oneLine(amount),
    CURRENCY: oneLine(invoice?.currency || 'EUR'),
    INVOICE_NUMBER: oneLine(invoice?.invoiceNumber),
    INVOICE_ISSUE_DATE: oneLine(invoice?.issuedOn),
    INVOICE_DUE_DATE: oneLine(invoice?.dueOn),
    PAYMENT_TERMS: invoice?.issuedOn && invoice?.dueOn ? `payable by ${invoice.dueOn}` : '',
    RESCHEDULE_NOTICE_DAYS: '7',
  };
  const fields: Record<string, string> = {};
  for (const [name, guess] of Object.entries(guesses)) fields[name] = oneLine(overrides[name] || guess);
  return { fields, deliverables };
}

/** Fill the template. Unfilled fields are listed in `missing` and stay in the text. */
export function fillSowTemplate(templateBody: string, input: SowInputs): Omit<SowDraft, 'templateRevision'> {
  const { fields, deliverables } = sowFields(input);
  const lines: string[] = [];
  let listed = false;
  for (const line of templateBody.split(/\r?\n/)) {
    if (AUTHOR_NOTE_LINE.test(line)) continue;
    if (DELIVERABLE_LINE.test(line)) {
      if (!listed) {
        lines.push(...(deliverables.length ? deliverables.map((item) => `- ${item}`) : ['- [DELIVERABLES]']));
        listed = true;
      }
      continue;
    }
    lines.push(line);
  }
  const missing = new Set<string>();
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(PLACEHOLDER, (match, name: string) => {
    if (fields[name]) return fields[name];
    missing.add(name);
    return match;
  });
  return { text, fields, deliverables, missing: [...missing] };
}

/** The Provider signs when the SoW is generated, on the owner's approval; the sponsor's block stays blank. */
export function presignProvider(text: string, signedOn: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === 'Provider' && lines.slice(lines.indexOf(line) + 1, lines.indexOf(line) + 6).some((next) => /^Signature:/.test(next.trim())));
  if (start < 0) return text;
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'Sponsor');
  return lines.map((line, index) => {
    if (index <= start || (end > 0 && index >= end)) return line;
    if (/^Date:/.test(line.trim())) return `Date: ${signedOn}`;
    if (/^Signature:/.test(line.trim())) return 'Signature: signed electronically by Alexey Grigorev (DataTalks.Club) via DataOps';
    return line;
  }).join('\n');
}

export async function draftSow(input: SowInputs): Promise<SowDraft> {
  const template = await loadKnowledgeEmailTemplate(SOW_TEMPLATE_ID);
  return { templateRevision: template.revision, ...fillSowTemplate(sowTemplateBody(template.markdown), input) };
}

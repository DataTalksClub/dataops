/**
 * Server rendering of governed email templates.
 *
 * A governed email is rendered here from one knowledge template at one exact
 * revision; only an active template approves itself. Every placeholder is filled from an explicit, named value
 * the caller supplied; sender and recipient names are owned by the server; an
 * unresolved placeholder is an error, never a sent email. The HTML is built
 * from the escaped text, so no value can become markup.
 */
import { createHash } from 'node:crypto';

import {
  KnowledgeEmailTemplateError,
  loadKnowledgeEmailTemplate,
  renderKnowledgeEmailTemplate,
} from '../sponsorDocs/knowledgeEmailTemplate';
import type { EmailContent, EmailRecipient, EmailTemplateBinding } from './model';

/** Placeholder names a caller may fill. Sender and recipient names are the server's. */
const PLACEHOLDER_NAME = /^[A-Z][A-Z0-9_-]{0,63}$/;
const SERVER_OWNED_PLACEHOLDERS = new Set(['SENDER_NAME', 'RECIPIENT_NAME']);
const MAX_VALUE_LENGTH = 2000;
const URL_PATTERN = /(https?:\/\/[^\s<>"']+)/gi;

export class GovernedTemplateError extends Error {
  constructor(readonly code: 'template_unavailable' | 'template_not_found' | 'render_failed' | 'invalid_values', message: string) {
    super(message);
    this.name = 'GovernedTemplateError';
  }
}

export interface GovernedTemplateInput {
  templateId: string;
  sectionHeading: string;
  subjectVariant?: string;
  values: unknown;
  recipients: EmailRecipient[];
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A link whose closing punctuation stays outside the anchor. */
function link(url: string): string {
  const target = url.replace(/[.,;:!?]+$/, '');
  return `<a href="${target}">${target}</a>${url.slice(target.length)}`;
}

/**
 * The text/html alternative of a plain-text email: blank-line separated
 * paragraphs, single line breaks kept, URLs linked. Everything is escaped
 * first, so the result carries only the markup written here.
 */
export function htmlFromText(text: string): string {
  const paragraphs = text.replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n/).filter((paragraph) => paragraph.trim());
  const body = paragraphs.map((paragraph) => (
    `<p>${paragraph
      .trim()
      .split('\n')
      .map((line) => escapeHtml(line.trim()).replace(URL_PATTERN, link))
      .join('<br>')}</p>`
  )).join('\r\n');
  return [
    '<!doctype html>',
    '<html><body style="margin:0;padding:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933">',
    body,
    '</body></html>',
  ].join('\r\n');
}

/**
 * Named placeholder values. A value is plain text of limited length: it is
 * inserted as text and escaped into HTML, so no value can inject markup.
 */
export function validateTemplateValues(raw: unknown, recipients: EmailRecipient[]): Record<string, string> | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'values must map uppercase placeholder names to text';
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!PLACEHOLDER_NAME.test(key)) return `placeholder "${key}" must be an uppercase name`;
    if (SERVER_OWNED_PLACEHOLDERS.has(key)) return `placeholder ${key} is filled by the server`;
    if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
      return `value of ${key} must be text of ${MAX_VALUE_LENGTH} characters or fewer`;
    }
    values[key] = value;
  }
  values.SENDER_NAME = 'Orin';
  // A greeting names one person; with several recipients, or an unnamed one, it stays generic.
  values.RECIPIENT_NAME = recipients.length === 1 && recipients[0].name ? recipients[0].name : 'there';
  return values;
}

/**
 * Render one governed template revision into the exact content an approval
 * binds. `active` says whether that revision may approve itself: only an
 * active template is governed; any other status is rendered for a person to
 * review.
 */
export async function renderGovernedTemplate(
  input: GovernedTemplateInput,
  envelope: Omit<EmailContent, 'subject' | 'text' | 'html'>,
): Promise<{ content: EmailContent; template: EmailTemplateBinding; active: boolean }> {
  let template;
  try {
    template = await loadKnowledgeEmailTemplate(input.templateId);
  } catch (error) {
    if (error instanceof KnowledgeEmailTemplateError) {
      throw new GovernedTemplateError('template_not_found', error.message);
    }
    throw new GovernedTemplateError('template_unavailable', 'The private knowledge template could not be loaded');
  }
  const values = validateTemplateValues(input.values, input.recipients);
  if (typeof values === 'string') throw new GovernedTemplateError('invalid_values', values);
  let rendered: { subject: string; body: string };
  try {
    rendered = renderKnowledgeEmailTemplate(template, {
      sectionHeading: input.sectionHeading,
      ...(input.subjectVariant ? { subjectVariant: input.subjectVariant } : {}),
      values,
    });
  } catch (error) {
    if (error instanceof KnowledgeEmailTemplateError) throw new GovernedTemplateError('render_failed', error.message);
    throw error;
  }
  // The template states its subject as a `Subject:` line; it is the subject, not the first line of the body.
  const text = rendered.body.replace(/^\s*Subject:.*(?:\n+|$)/i, '').trim();
  if (!text || !rendered.subject.trim()) throw new GovernedTemplateError('render_failed', 'The template rendered an empty email');
  return {
    content: {
      ...envelope,
      subject: rendered.subject.trim(),
      text,
      html: htmlFromText(text),
    },
    template: {
      id: template.id,
      revision: template.revision,
      sectionHeading: input.sectionHeading,
      ...(input.subjectVariant ? { subjectVariant: input.subjectVariant } : {}),
      values: Object.fromEntries(Object.entries(values).filter(([key]) => !SERVER_OWNED_PLACEHOLDERS.has(key))),
      digest: createHash('sha256').update(template.markdown).digest('hex'),
    },
    active: template.status === 'active',
  };
}

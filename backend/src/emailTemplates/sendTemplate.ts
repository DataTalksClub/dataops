/**
 * One templated email from a private knowledge template, sent from Orin's
 * mailbox and recorded on its owning Task.
 *
 * `dataops email send-template` (POST /api/email-templates/send) and the guest
 * reminder automation both send through here, so a person and the automation
 * meet the same rendering, recipient and evidence rules.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getTaskConsistent, TaskVersionConflictError, updateTask } from '../db/tasks';
import {
  deliverRenderedEmail,
  type SponsorDocEmailDelivery,
} from '../sponsorDocs/emailDelivery';
import {
  KnowledgeEmailTemplateError,
  loadKnowledgeEmailTemplate,
  renderKnowledgeEmailTemplate,
  type KnowledgeEmailTemplate,
  type RenderedKnowledgeEmail,
} from '../sponsorDocs/knowledgeEmailTemplate';

export const TEMPLATED_EMAIL_ACTOR = 'system:templated-email';

export interface KnowledgeTemplateSendInput {
  templateId: string;
  sectionHeading: string;
  subjectVariant?: string;
  afterOpeningParagraphSection?: string;
  /** Uppercase placeholder values; SENDER_NAME and RECIPIENT_NAME are server-owned. */
  values: Record<string, string>;
  recipientEmail: string;
  recipientName?: string;
  /** Several guests on one message: the exact To list. `recipientEmail` is then its first entry. */
  recipients?: string[];
  taskId: string;
  /** Domain-owned Cc list; omitted keeps the sender's default Cc. */
  cc?: string[];
  /** Send the Cc list exactly as given. */
  exactCc?: boolean;
  /** Reply in this Gmail thread instead of starting a new one. */
  threadId?: string;
  /** This message's own RFC 5322 Message-ID, so a later read can tell whether Gmail accepted it. */
  messageId?: string;
}

export type KnowledgeTemplateSendResult =
  | { ok: true; template: KnowledgeEmailTemplate; draft: RenderedKnowledgeEmail; delivery: SponsorDocEmailDelivery & { templateId: string; templateRevision: string } }
  | { ok: false; code: 'email_template_not_found' | 'email_template_unavailable' | 'email_template_render_failed'; message: string };

/** The values a template is rendered with: the caller's, plus the server-owned sender and recipient names. */
export function templateValuesWithNames(values: Record<string, string>, recipientName?: string): Record<string, string> {
  return { ...values, SENDER_NAME: 'Orin', ...(recipientName ? { RECIPIENT_NAME: recipientName } : {}) };
}

type RenderedTemplateSection = { template: KnowledgeEmailTemplate; draft: RenderedKnowledgeEmail };

/** Render from the caller's checked template, or load it when none is supplied. */
export async function renderKnowledgeTemplateSection(
  input: Pick<KnowledgeTemplateSendInput, 'templateId' | 'sectionHeading' | 'subjectVariant' | 'afterOpeningParagraphSection' | 'values' | 'recipientName'>,
  loadedTemplate?: KnowledgeEmailTemplate,
): Promise<
  | ({ ok: true } & RenderedTemplateSection)
  | { ok: false; code: 'email_template_not_found' | 'email_template_unavailable' | 'email_template_render_failed'; message: string }
> {
  let template: KnowledgeEmailTemplate;
  try {
    template = loadedTemplate ?? await loadKnowledgeEmailTemplate(input.templateId);
  } catch (error) {
    if (error instanceof KnowledgeEmailTemplateError) return { ok: false, code: 'email_template_not_found', message: error.message };
    return { ok: false, code: 'email_template_unavailable', message: 'The private knowledge template is unavailable' };
  }
  try {
    const draft = renderKnowledgeEmailTemplate(template, {
      sectionHeading: input.sectionHeading,
      subjectVariant: input.subjectVariant,
      afterOpeningParagraphSection: input.afterOpeningParagraphSection,
      values: templateValuesWithNames(input.values, input.recipientName),
    });
    return { ok: true, template, draft };
  } catch (error) {
    if (error instanceof KnowledgeEmailTemplateError) return { ok: false, code: 'email_template_render_failed', message: error.message };
    throw error;
  }
}

async function recordEmailOnTask(
  client: DynamoDBDocumentClient,
  taskId: string,
  templateId: string,
  delivery: SponsorDocEmailDelivery,
): Promise<void> {
  if (delivery.state !== 'sent' || !delivery.messageId) return;
  const noteText = `Templated email sent (${templateId}; Gmail message ID: ${delivery.messageId})`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const task = await getTaskConsistent(client, taskId);
    if (!task) throw new Error(`Task ${taskId} not found after email send`);
    if ((task.notesLog || []).some((note) => note.text === noteText)) return;
    const now = new Date().toISOString();
    try {
      await updateTask(client, task.id, {
        currentTask: task,
        expectedVersion: task.version,
        patch: {
          notesLog: [...(task.notesLog || []), {
            id: randomUUID(),
            text: noteText,
            authorId: TEMPLATED_EMAIL_ACTOR,
            createdAt: now,
          }],
        },
        historyEvents: [{
          id: randomUUID(),
          taskId: task.id,
          ...(task.cardId ? { cardId: task.cardId } : {}),
          action: 'noted',
          actorId: TEMPLATED_EMAIL_ACTOR,
          note: noteText,
          createdAt: now,
        }],
        actorId: TEMPLATED_EMAIL_ACTOR,
        triggerKind: 'templated-email-sent',
      });
      return;
    } catch (error) {
      if (!(error instanceof TaskVersionConflictError) || attempt === 2) throw error;
    }
  }
}

/**
 * Render the section, send it from Orin's mailbox and note the Gmail message
 * ID on the owning Task. A template problem is returned, not thrown; a
 * delivery that did not happen comes back with its reason in `delivery`.
 */
export async function sendKnowledgeTemplateEmail(
  client: DynamoDBDocumentClient,
  input: KnowledgeTemplateSendInput,
): Promise<KnowledgeTemplateSendResult> {
  const rendered = await renderKnowledgeTemplateSection(input);
  if (!rendered.ok) return rendered;
  return deliverKnowledgeTemplateEmail(client, input, rendered);
}

/** Deliver the exact draft the caller already checked and record it on the Task. */
export async function deliverKnowledgeTemplateEmail(
  client: DynamoDBDocumentClient,
  input: Omit<KnowledgeTemplateSendInput, 'templateId' | 'sectionHeading' | 'subjectVariant' | 'afterOpeningParagraphSection' | 'values'>,
  rendered: RenderedTemplateSection,
): Promise<Extract<KnowledgeTemplateSendResult, { ok: true }>> {
  const { template, draft } = rendered;
  const emailDelivery = await deliverRenderedEmail(client, {
    draft,
    recipientEmail: input.recipientEmail,
    recipientName: input.recipientName || null,
    taskId: input.taskId,
    ...(input.recipients?.length ? { recipients: input.recipients } : {}),
    ...(input.cc ? { cc: input.cc } : {}),
    ...(input.exactCc ? { exactCc: true } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
  });
  const delivery = {
    ...emailDelivery,
    templateId: template.id,
    templateRevision: template.revision,
    ...(emailDelivery.state === 'sent' ? { taskId: input.taskId } : {}),
  };
  if (delivery.state === 'sent') await recordEmailOnTask(client, input.taskId, template.id, delivery);
  return { ok: true, template, draft, delivery };
}

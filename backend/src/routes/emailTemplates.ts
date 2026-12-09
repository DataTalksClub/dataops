import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { resolveInteractiveActor } from '../identity/actor';
import { isBlockedRecipient } from '../identity/operatingIdentities';
import { getTaskConsistent } from '../db/tasks';
import { SPONSOR_DOC_EMAIL_CC, SPONSOR_DOC_EMAIL_FROM } from '../sponsorDocs/emailDelivery';
import { sendKnowledgeTemplateEmail } from '../emailTemplates/sendTemplate';
import { recordSponsorRouteAfterSend, SponsorRouteError } from '../newsletter/sponsorRoute';
import { noStoreJson, parseJsonObjectEventOrEmpty } from '../http';
import type { LambdaEvent, LambdaResponse } from '../types';

const SEND_PATH = '/api/email-templates/send';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function emailTemplateValues(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z][A-Z0-9_-]{0,63}$/.test(key) || key === 'SENDER_NAME' || key === 'RECIPIENT_NAME') return null;
    if (typeof value !== 'string' || value.length > 10000) return null;
    values[key] = value;
  }
  return values;
}

export async function handleEmailTemplateRoutes(
  reqPath: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (reqPath !== SEND_PATH) return null;
  if (method.toUpperCase() !== 'POST') return noStoreJson(405, { error: 'Method not allowed' });
  const actor = await resolveInteractiveActor(client, event, 'work-write');
  if (!actor.ok) return actor.response;

  const body = parseJsonObjectEventOrEmpty(event);
  if (!body) return noStoreJson(400, { error: 'Invalid JSON body' });
  const templateId = typeof body.templateId === 'string' ? body.templateId.trim() : '';
  const sectionHeading = typeof body.sectionHeading === 'string' ? body.sectionHeading.trim() : '';
  const recipientEmail = typeof body.recipientEmail === 'string' ? body.recipientEmail.trim().toLowerCase() : '';
  const recipientName = typeof body.recipientName === 'string' ? body.recipientName.trim() : '';
  const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
  const subjectVariant = typeof body.subjectVariant === 'string' ? body.subjectVariant.trim() : undefined;

  if (!/^[a-z0-9][a-z0-9._-]{1,127}$/.test(templateId)) return noStoreJson(400, { error: 'A valid templateId is required' });
  if (!sectionHeading || sectionHeading.length > 200 || /[\r\n\x00-\x1f]/.test(sectionHeading)) {
    return noStoreJson(400, { error: 'A valid sectionHeading is required' });
  }
  if (subjectVariant && (subjectVariant.length > 100 || /[\r\n\x00-\x1f]/.test(subjectVariant))) {
    return noStoreJson(400, { error: 'Invalid subjectVariant' });
  }
  if (!EMAIL.test(recipientEmail)) return noStoreJson(400, { error: 'A valid recipientEmail is required' });
  if (isBlockedRecipient(recipientEmail)) {
    return noStoreJson(422, { error: `Emails are never sent to ${recipientEmail}`, code: 'blocked_recipient' });
  }
  if (!taskId || taskId.length > 128) return noStoreJson(400, { error: 'An owning taskId is required' });
  const values = emailTemplateValues(body.values);
  if (!values) return noStoreJson(400, { error: 'values must map uppercase placeholder names to strings; sender and recipient names are server-owned' });

  const task = await getTaskConsistent(client, taskId);
  if (!task) return noStoreJson(404, { error: `Task ${taskId} not found` });

  const sent = await sendKnowledgeTemplateEmail(client, {
    templateId, sectionHeading, subjectVariant, values, recipientEmail, recipientName: recipientName || undefined, taskId,
  });
  if (!sent.ok) {
    const status = sent.code === 'email_template_not_found' ? 404 : sent.code === 'email_template_unavailable' ? 503 : 422;
    return noStoreJson(status, { error: sent.message, code: sent.code });
  }
  const delivery = sent.delivery;
  if (delivery.state === 'sent') {
    try {
      await recordSponsorRouteAfterSend(client, taskId, delivery);
    } catch (error) {
      if (error instanceof SponsorRouteError) return noStoreJson(500, { error: error.message, code: 'sponsor_route_not_recorded', emailDelivery: delivery });
      throw error;
    }
  }
  return noStoreJson(200, {
    emailDelivery: delivery,
    sender: SPONSOR_DOC_EMAIL_FROM,
    cc: [SPONSOR_DOC_EMAIL_CC],
  });
}

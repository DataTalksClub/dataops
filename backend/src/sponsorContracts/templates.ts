import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { validContractEmail } from '../db/sponsorContracts';
import { TABLE_SPONSOR_CRM } from '../db/tableNames';
import { realDate } from '../sponsorCrm/model';
import type { StudentFields } from './studentDetails';

const fields = ['name', 'address', 'email', 'project', 'option', 'tuition', 'deadline', 'company'] as const;
const placeholders = /\{\{([a-z]+)\}\}/g;
const singleLine = (value: unknown, limit: number) => typeof value === 'string'
  && value.length <= limit && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value.trim() : '';

export interface ContractTemplate {
  id: string;
  title: string;
  text: string;
  countersigner: { name: string; email: string };
  tuitionByOption: Record<string, string>;
  createdAt: string;
  createdBy: string;
}

export function parseContractTemplate(id: string, body: Record<string, unknown>, actor: string): ContractTemplate | string {
  const title = singleLine(body.title, 200);
  const text = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
  const countersigner = body.countersigner as Record<string, unknown> | undefined;
  const name = singleLine(countersigner?.name, 200);
  const email = singleLine(countersigner?.email, 254).toLowerCase();
  const options = body.tuitionByOption as Record<string, unknown> | undefined;
  const tuitionByOption = Object.fromEntries(['1', '2', '3'].map(option => [option, singleLine(options?.[option], 32)]));
  const names = new Set([...text.matchAll(placeholders)].map(match => match[1]));
  if (!title || !name || !validContractEmail(email)) return 'Provide a title and a valid countersigner name and email.';
  if (!text || Buffer.byteLength(text) > 60_000 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text.replace(/\n/g, ''))) {
    return 'Provide plain-text agreement terms up to 60 KB.';
  }
  if (names.size !== fields.length || !fields.every(field => names.has(field)) || /\{\{|\}\}/.test(text.replaceAll(placeholders, ''))) {
    return 'The template must include {{name}}, {{address}}, {{email}}, {{project}}, {{option}}, {{tuition}}, {{deadline}} and {{company}}.';
  }
  if (Object.values(tuitionByOption).some(value => !value)) return 'Set the upfront tuition for each of options 1, 2 and 3.';
  return { id, title, text, countersigner: { name, email }, tuitionByOption, createdAt: new Date().toISOString(), createdBy: actor };
}

export function templateStudentFields(input: Record<string, unknown>, template: ContractTemplate): StudentFields | undefined {
  const [name, address, email, project, option, tuition, deadline, company] = fields.map(field => singleLine(input[field], field === 'email' ? 254 : 400));
  if (!name || !address || !project || !company || !validContractEmail(email) || email.toLowerCase() === template.countersigner.email
    || !/^[123]$/.test(option) || !realDate(deadline)) return;
  const expectedTuition = template.tuitionByOption[option];
  if (input.tuition !== undefined && tuition !== expectedTuition) return;
  return { name, address, email: email.toLowerCase(), project, option, tuition: expectedTuition, deadline, company };
}

export function fillTemplate(template: ContractTemplate, details: StudentFields) {
  return template.text.replaceAll(placeholders, (_placeholder, field: keyof StudentFields) => details[field]);
}

const templateKey = (id: string) => ({ PK: 'CONTRACT_TEMPLATE#' + id, SK: 'CONTRACT_TEMPLATE#' + id });

export async function saveContractTemplate(client: DynamoDBDocumentClient, template: ContractTemplate) {
  await client.send(new PutCommand({
    TableName: TABLE_SPONSOR_CRM, Item: { ...templateKey(template.id), ...template },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
}

export async function getContractTemplate(client: DynamoDBDocumentClient, id: string): Promise<ContractTemplate | undefined> {
  const { Item } = await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: templateKey(id), ConsistentRead: true }));
  if (!Item) return;
  const { PK: _pk, SK: _sk, ...template } = Item;
  return template as ContractTemplate;
}

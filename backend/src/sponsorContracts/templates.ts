import { DeleteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { validContractEmail } from '../db/sponsorContracts';
import { TABLE_SPONSOR_CRM } from '../db/tableNames';
import { MAX_CELLS, markdownBlocks, markdownUsedFields } from './markdownTemplate';

const singleLine = (value: unknown, limit: number) => typeof value === 'string'
  && value.length <= limit && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value.trim() : '';

export interface ContractTemplate {
  id: string;
  title: string;
  /** Markdown agreement text with bracketed UI markers (markdownTemplate.ts). */
  text: string;
  countersigner: { name: string; email: string };
  /** Optional feature: the tuition for each option of the option dropdown
   * (keys are the option numbers). Empty when the template has no dropdown. */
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
  const options = body.tuitionByOption;
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) return 'tuitionByOption must map option numbers to tuition amounts.';
  const entries = Object.entries((options || {}) as Record<string, unknown>);
  if (entries.some(([option, value]) => !/^[A-Za-z0-9]{1,8}$/.test(option) || !singleLine(value, 32))) {
    return 'tuitionByOption must map option numbers to tuition amounts.';
  }
  const tuitionByOption = Object.fromEntries(entries.map(([option, value]) => [option, singleLine(value, 32)]));
  if (!title || !name || !validContractEmail(email)) return 'Provide a title and a valid countersigner name and email.';
  if (!text || Buffer.byteLength(text) > 60_000 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text.replace(/\n/g, ''))) {
    return 'Provide the Markdown agreement text (up to 60 KB) with bracketed UI markers.';
  }
  // The text is plain Markdown with bracketed UI markers. The template
  // declares its own fields and features: no marker is mandatory, anything
  // that is not a marker renders as literal text, so a mistyped marker stays
  // visible in the issued document. Two structural limits only: a row pairs
  // at most two cells, and the option dropdown needs its options.
  if (markdownBlocks(text).some(block => block.type === 'row' && block.cells.length > MAX_CELLS)) {
    return 'A row pairs at most ' + MAX_CELLS + ' cells (separated by a ||| line).';
  }
  if (markdownUsedFields(text).option && !entries.length) return 'The option dropdown needs tuitionByOption.';
  return { id, title, text, countersigner: { name, email }, tuitionByOption, createdAt: new Date().toISOString(), createdBy: actor };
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

export async function deleteContractTemplate(client: DynamoDBDocumentClient, id: string) {
  await client.send(new DeleteCommand({
    TableName: TABLE_SPONSOR_CRM, Key: templateKey(id),
    ConditionExpression: 'attribute_exists(PK)',
  }));
}

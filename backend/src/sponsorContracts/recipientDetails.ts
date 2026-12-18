import { PDFDocument, PDFTextField } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { liberationSerifRegular } from '../documents/fonts/liberationSerifRegular';

import { drawInk, type Ink } from './phoneSignature';

const names = ['signer_name', 'signer_address', 'signer_signature', 'signer_date'] as const;

const ownerFields = [...names, 'owner_signature', 'owner_date'];
const expected = (owner: boolean) => owner ? ownerFields : names;

async function openForm(source: Uint8Array, required: readonly string[], allowed: readonly string[]) {
  const pdf = await PDFDocument.load(source, { updateMetadata: false });
  const form = pdf.getForm();
  const fields = form.getFields();
  if (fields.length !== allowed.length || fields.some(field => !allowed.includes(field.getName()))) return;
  const inputs = required.map(name => fields.find(field => field.getName() === name));
  if (!inputs.every((field): field is PDFTextField => field instanceof PDFTextField)) return;
  return { pdf, form, inputs };
}

export async function recipientDefaults(source: Uint8Array, owner = false) {
  try {
    const opened = await openForm(source, expected(owner), expected(owner));
    if (!opened) return;
    const [name, address] = opened.inputs;
    return { name: name.getText() || '', address: address.getText() || '' };
  } catch {
    return undefined;
  }
}

export function recipientFields(input: unknown) {
  if (!input || typeof input !== 'object') return;
  const { name, address } = input as Record<string, unknown>;
  if (typeof name !== 'string' || typeof address !== 'string') return;
  const clean = (value: string) => value.trim().replace(/\s+/gu, ' ');
  const details = { name: clean(name), address: clean(address) };
  if (Object.values(details).some(value => !value || value.length > 160 || /\p{Cc}/u.test(value))) return;
  return details;
}

async function fill(source: Uint8Array, keys: readonly string[], allowed: readonly string[], values: string[], stamps: Record<string, Ink> = {}) {
  const opened = await openForm(source, keys, allowed);
  if (!opened) throw new Error('Invalid agreement fields');
  const { pdf, form, inputs } = opened;
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(Buffer.from(liberationSerifRegular, 'base64'), { subset: true });
  const supported = new Set(font.getCharacterSet());
  for (const [index, field] of inputs.entries()) {
    const value = values[index];
    if (Array.from(value).some(character => !supported.has(character.codePointAt(0)!))) {
      throw new Error('Unsupported character in agreement details');
    }
    field.setText(value);
    field.updateAppearances(font);
    field.enableReadOnly();
  }
  const drawings = Object.entries(stamps).map(([field, ink]) => {
    const widget = inputs[keys.indexOf(field)].acroField.getWidgets()[0];
    const page = pdf.getPages().find(page => page.ref === widget?.P());
    if (!page || !widget) throw new Error('Missing signature line');
    return { page, ink, placement: widget.getRectangle() };
  });
  if (keys.length === allowed.length) form.flatten({ updateFieldAppearances: false });
  for (const { page, ink, placement } of drawings) {
    const scale = Math.min((placement.width - 6) / 600, (placement.height - 4) / 200);
    drawInk(page, ink, placement.x + 3, placement.y + placement.height - 2, scale);
  }
  return Buffer.from(await pdf.save({ updateFieldAppearances: false }));
}

export async function filledRecipientPdf(source: Uint8Array, details: { name: string; address: string }, owner = false) {
  return fill(source, names.slice(0, 2), expected(owner), [details.name, details.address]);
}

export async function signedRecipientPdf(source: Uint8Array, details: { name: string; address: string }, date: string, owner?: { date: string; ink: Ink }, recipientInk?: Ink) {
  const fields = expected(Boolean(owner));
  const values = [details.name, details.address, recipientInk ? '' : '/s/ ' + details.name, date];
  if (owner) values.push('', owner.date);
  return fill(source, fields, fields, values, { ...(recipientInk && { signer_signature: recipientInk }), ...(owner && { owner_signature: owner.ink }) });
}

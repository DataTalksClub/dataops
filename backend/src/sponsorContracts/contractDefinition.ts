import yaml from 'js-yaml';
import { validContractEmail } from '../db/sponsorContracts';
import { realDate } from '../sponsorCrm/model';

/**
 * The one contract definition format: a YAML document. It declares the
 * contract's metadata, its languages and layout, its parties as structured
 * objects, its elements (what is filled in, by whom), its sections (the
 * clauses) and the signing roles. The system renders, fills and issues
 * exactly what the definition declares: there is no required field set, no
 * required option list and no whitelist of fields (see docs/contract-definition.md).
 *
 * A definition is used directly for a one-off contract, or saved as a
 * reusable template; the format is the same either way.
 */

/** A value or a map from language code to value. */
export type Localized = string | Record<string, string>;
export type AgreementValues = Record<string, string>;
export type SigningRole = 'signer' | 'countersigner';

export interface DefinitionItem { value: string; label?: Localized; data?: Record<string, string> }
export interface DefinitionElement {
  id: string;
  type: 'text' | 'date' | 'dropdown' | 'signature';
  filledBy: 'sender' | 'signer';
  label?: Localized;
  required: boolean;
  items?: DefinitionItem[];
}

type Raw = Record<string, any>;
export interface ContractDefinition {
  id?: string;
  title: Localized;
  languages: string[];
  layout: 'single' | 'columns';
  prevailing?: string;
  parties: Raw;
  elements: Raw[];
  sections: Raw[];
  signatures: string[];
}

export type MarkerSegment =
  | { text: string; bold?: true }
  | { element: string }
  | { signature: SigningRole }
  | { date: SigningRole };

export type MarkdownBlock =
  | { type: 'h4'; text: string; gap: boolean }
  | { type: 'p'; text: string; gap: boolean }
  | { type: 'p'; segments: MarkerSegment[]; gap: boolean }
  | { type: 'li'; marker: string; segments: MarkerSegment[]; gap: boolean }
  | { type: 'row'; cells: MarkdownBlock[][]; gap: boolean };

export const MAX_DEFINITION_BYTES = 200_000;

const singleLine = (value: unknown, limit: number) => typeof value === 'string'
  && value.length <= limit && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value.trim() : '';

const isObject = (value: unknown): value is Raw => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Parses the YAML text. The only failures are a document that is not YAML
 * or not a mapping: what the mapping declares is rendered as declared. */
export function parseDefinition(source: unknown): ContractDefinition | string {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > MAX_DEFINITION_BYTES) {
    return 'Provide the contract definition as YAML text (up to 200 KB).';
  }
  let doc: unknown;
  try { doc = yaml.load(source); } catch (error) { return 'The contract definition is not valid YAML: ' + String((error as Error).message).split('\n')[0]; }
  if (!isObject(doc)) return 'The contract definition must be a YAML mapping.';
  const languages = Array.isArray(doc.languages) && doc.languages.length ? doc.languages.map(String) : ['en'];
  return {
    id: typeof doc.id === 'string' ? doc.id : undefined,
    title: (typeof doc.title === 'string' || isObject(doc.title)) ? doc.title : 'Agreement',
    languages,
    layout: doc.layout === 'columns' ? 'columns' : 'single',
    prevailing: typeof doc.prevailing === 'string' ? doc.prevailing : undefined,
    parties: isObject(doc.parties) ? doc.parties : {},
    elements: Array.isArray(doc.elements) ? doc.elements.filter(isObject) : [],
    sections: Array.isArray(doc.sections) ? doc.sections : [],
    signatures: Array.isArray(doc.signatures) ? doc.signatures.map(String) : [],
  };
}

export function pick(value: unknown, lang: string, def: Pick<ContractDefinition, 'languages'>): string {
  if (typeof value === 'string') return value;
  if (isObject(value)) return String(value[lang] ?? value[def.languages[0]] ?? '');
  return '';
}

/** The title as one line: every language version, joined by " / ". */
export const definitionTitle = (def: ContractDefinition): string => typeof def.title === 'string'
  ? def.title : def.languages.map((lang) => pick(def.title, lang, def)).filter(Boolean).join(' / ');

const PARTY_FIELDS = ['name', 'legal_form', 'brand', 'address', 'email', 'vat_id', 'tax_id'] as const;
const ADDRESS_PARTS = ['street', 'zip', 'city', 'country'] as const;
const isAddressParts = (spec: unknown): spec is Raw => isObject(spec) && ADDRESS_PARTS.some((part) => part in spec);
const FIELD_LABELS: Record<string, Record<string, string>> = {
  en: { address: 'Address', email: 'Email', vat_id: 'VAT ID', tax_id: 'Tax number', name: 'Name', legal_form: 'Legal form', brand: 'Brand', place_date: 'Place, date', signature: 'Signature', date: 'Date' },
  de: { address: 'Anschrift', email: 'E-Mail', vat_id: 'USt-IdNr.', tax_id: 'Steuernummer', name: 'Name', legal_form: 'Rechtsform', brand: 'Marke', place_date: 'Ort, Datum', signature: 'Unterschrift', date: 'Datum' },
};
const DEFINED_AS: Record<string, string> = { en: 'the “%”', de: 'im Folgenden „%“' };
const fieldLabel = (key: string, lang: string) => (FIELD_LABELS[lang] || FIELD_LABELS.en)[key] || FIELD_LABELS.en[key] || key;

/** A party field is a literal value, `{element: id}` (a reference to an
 * element), or an input declared in place: `{filled_by: sender|signer,
 * label?}`. A party's own `filled_by` makes every field it leaves empty
 * (null) an input of that kind. */
type FieldSource = { literal: string } | { element: string } | undefined;

function fieldSource(def: ContractDefinition, role: string, path: string[], spec: unknown, partyFilledBy: unknown, lang = def.languages[0]): FieldSource {
  if (typeof spec === 'string' && spec.trim()) return { literal: spec };
  // A literal that differs by language: a map of language code to text.
  if (isObject(spec) && !('element' in spec) && !('filled_by' in spec) && !('label' in spec)) {
    const literal = pick(spec, lang, def);
    return literal ? { literal } : undefined;
  }
  if (isObject(spec) && typeof spec.element === 'string') return { element: spec.element };
  if (isObject(spec) && (spec.filled_by === 'sender' || spec.filled_by === 'signer')) return { element: [role, ...path].join('.') };
  if ((spec === null || spec === '') && (partyFilledBy === 'sender' || partyFilledBy === 'signer')) return { element: [role, ...path].join('.') };
  return undefined;
}

function* partyInputs(def: ContractDefinition): Generator<{ id: string; spec: Raw; filledBy: 'sender' | 'signer' }> {
  for (const [role, party] of Object.entries(def.parties)) {
    if (!isObject(party)) continue;
    const whole = party.filled_by;
    const visit = (path: string[], spec: unknown) => {
      const source = fieldSource(def, role, path, spec, whole);
      if (source && 'element' in source && source.element === [role, ...path].join('.')) {
        const filledBy = isObject(spec) && (spec.filled_by === 'sender' || spec.filled_by === 'signer') ? spec.filled_by : whole;
        return { id: source.element, spec: isObject(spec) ? spec : {}, filledBy: filledBy as 'sender' | 'signer' };
      }
    };
    for (const field of PARTY_FIELDS) {
      if (field === 'address' && isAddressParts(party.address)) {
        for (const part of ADDRESS_PARTS) {
          if (!(part in party.address)) continue;
          const found = visit(['address', part], party.address[part]);
          if (found) yield found;
        }
        continue;
      }
      if (!(field in party)) continue;
      const found = visit([field], party[field]);
      if (found) yield found;
    }
  }
}

/** Every element of the definition: the two reserved identity elements of
 * the invited signer (`name`, typed by the signer; `email`, set by the
 * sender), the declared elements list and the inputs declared inside parties. */
export function definitionElements(def: ContractDefinition): DefinitionElement[] {
  const elements: DefinitionElement[] = [
    { id: 'name', type: 'text', filledBy: 'signer', required: true, label: 'Name' },
    { id: 'email', type: 'text', filledBy: 'sender', required: true, label: 'Email' },
  ];
  const known = new Set(elements.map((item) => item.id));
  for (const raw of def.elements) {
    const id = typeof raw.id === 'string' ? raw.id : '';
    if (!/^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(id) || known.has(id)) continue;
    known.add(id);
    const type = ['text', 'date', 'dropdown', 'signature'].includes(raw.type) ? raw.type : 'text';
    const items = Array.isArray(raw.items) ? raw.items.filter((item: unknown) => isObject(item) || typeof item === 'string').map((item: unknown): DefinitionItem => {
      if (typeof item === 'string') return { value: item };
      const entry = item as Raw;
      return { value: String(entry.value ?? ''), ...(entry.label !== undefined && { label: entry.label }),
        ...(isObject(entry.data) && { data: Object.fromEntries(Object.entries(entry.data).map(([key, value]) => [key, String(value)])) }) };
    }) : undefined;
    elements.push({ id, type, filledBy: raw.filled_by === 'sender' ? 'sender' : 'signer', required: raw.required !== false,
      ...(raw.label !== undefined && { label: raw.label }), ...(type === 'dropdown' && { items: items || [] }) });
  }
  for (const input of partyInputs(def)) {
    if (known.has(input.id)) continue;
    known.add(input.id);
    const [, ...path] = input.id.split('.');
    elements.push({ id: input.id, type: 'text', filledBy: input.filledBy, required: input.spec.required !== false,
      label: input.spec.label ?? path.join(' ') });
  }
  return elements;
}

/** Data an element's items carry is addressed as `id.key`; the selected
 * item's data lands in the values under that key. */
const itemFor = (element: DefinitionElement, value: string) => element.items?.find((item) => item.value === value);

const isInputElement = (element: DefinitionElement) => element.type !== 'signature' && !['name', 'email'].includes(element.id);

/** Operator input at issue time. The invited signer's name and email are
 * always required; the sender cannot reuse the countersigner's email. An
 * element filled by the sender must be given; one filled by the signer may
 * be prefilled or left for the signer. A dropdown value must be one of its
 * items. Keys the definition does not declare are ignored. */
export function issueValues(input: Record<string, unknown>, def: ContractDefinition): AgreementValues | undefined {
  const name = singleLine(input.name, 400);
  const email = singleLine(input.email, 254).toLowerCase();
  const countersignerEmail = String(partyLiteral(def, 'countersigner', 'email') || '').toLowerCase();
  if (!name || !validContractEmail(email) || (countersignerEmail && email === countersignerEmail)) return;
  const values: AgreementValues = { name, email };
  for (const element of definitionElements(def).filter(isInputElement)) {
    const raw = input[element.id];
    const value = raw === undefined || raw === '' ? '' : singleLine(raw, 400);
    if (raw !== undefined && raw !== '' && !value) return;
    if (!value && element.filledBy === 'sender' && element.required) return;
    if (value && !validElementValue(element, value)) return;
    values[element.id] = value;
    Object.assign(values, itemData(element, value));
  }
  return values;
}

const validElementValue = (element: DefinitionElement, value: string) => element.type === 'dropdown'
  ? Boolean(itemFor(element, value)) : element.type !== 'date' || realDate(value);

const itemData = (element: DefinitionElement, value: string): AgreementValues => Object.fromEntries(
  Object.entries(itemFor(element, value)?.data || {}).map(([key, entry]) => [element.id + '.' + key, entry]));

/** Stand-in values for rendering without issuing: the signer identity, a
 * sample for every sender-filled element (the first item of a dropdown).
 * Elements the signer completes stay blank, as in a freshly issued draft. */
export function proofValues(def: ContractDefinition): AgreementValues {
  const values: AgreementValues = { name: 'Proof Signer', email: 'proof@example.test' };
  for (const element of definitionElements(def).filter(isInputElement)) {
    const first = element.items?.[0]?.value;
    values[element.id] = element.type === 'dropdown' ? first || ''
      : element.filledBy === 'sender' ? (element.type === 'date' ? '2027-01-01' : 'Proof ' + element.id) : '';
    if (element.type === 'dropdown' && first) Object.assign(values, itemData(element, first));
  }
  return values;
}

/** The signer's own submission on the signing page. Every element the
 * signer fills is required unless the definition says `required: false`;
 * what the sender filled keeps the operator's value (`prefilled`), which
 * always wins. */
export function signerDetails(input: unknown, def: ContractDefinition, signerEmail: string, prefilled: AgreementValues | undefined): AgreementValues | undefined {
  if (!isObject(input)) return;
  const value = (key: string) => typeof input[key] === 'string' ? (input[key] as string).trim() : '';
  const details: AgreementValues = { name: value('name'), email: signerEmail };
  const optional = new Set<string>();
  for (const element of definitionElements(def).filter(isInputElement)) {
    const given = element.filledBy === 'sender' ? prefilled?.[element.id] || '' : value(element.id);
    if (given && !validElementValue(element, given)) return;
    details[element.id] = given;
    Object.assign(details, itemData(element, given));
    if (!element.required) optional.add(element.id);
  }
  const bad = Object.entries(details).some(([key, entry]) => (!entry && !optional.has(key)) || entry.length > 400 || /[\x00-\x1f\x7f]/.test(entry));
  return bad ? undefined : details;
}

/** The literal value of a party field, when the definition gives one. */
export function partyLiteral(def: ContractDefinition, role: string, field: string): string {
  const party = def.parties[role];
  return isObject(party) && typeof party[field] === 'string' ? party[field] : '';
}

/** The countersigner declared by the definition, if any: a party under the
 * role `countersigner` with a literal name and email. */
export function definitionCountersigner(def: ContractDefinition): { name: string; email: string } | undefined {
  const name = partyLiteral(def, 'countersigner', 'name');
  const email = partyLiteral(def, 'countersigner', 'email').toLowerCase();
  return name && validContractEmail(email) ? { name, email } : undefined;
}

// ---------------------------------------------------------------------------
// Compilation: definition -> the blocks the PDF and the signing page render.

const REF = /\{\{\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}/g;
const roleOf = (name: string): SigningRole | undefined => (name === 'signer' || name === 'countersigner' ? name : undefined);

interface Compiler { def: ContractDefinition; ids: Set<string> }

function textSegments(ctx: Compiler, text: string): MarkerSegment[] {
  const out: MarkerSegment[] = [];
  const push = (chunk: string) => {
    let last = 0;
    for (const match of chunk.matchAll(/\*\*(.+?)\*\*/g)) {
      if (match.index > last) out.push({ text: chunk.slice(last, match.index) });
      out.push({ text: match[1], bold: true });
      last = match.index + match[0].length;
    }
    if (last < chunk.length) out.push({ text: chunk.slice(last) });
  };
  let last = 0;
  for (const match of text.matchAll(REF)) {
    const ref = match[1];
    const [kind, role] = ref.split('.');
    let segment: MarkerSegment | undefined;
    if (ctx.ids.has(ref)) segment = { element: ref };
    else if (kind === 'signature' && roleOf(role)) segment = { signature: roleOf(role)! };
    else if (kind === 'date' && roleOf(role)) segment = { date: roleOf(role)! };
    if (!segment) continue;
    if (match.index > last) push(text.slice(last, match.index));
    out.push(segment);
    last = match.index + match[0].length;
  }
  if (last < text.length) push(text.slice(last));
  return out.length ? out : [{ text }];
}

const paragraph = (ctx: Compiler, text: string, gap: boolean): MarkdownBlock => {
  const segments = textSegments(ctx, text);
  return segments.length === 1 && 'text' in segments[0] && !segments[0].bold ? { type: 'p', text, gap } : { type: 'p', segments, gap };
};

function sourceSegments(ctx: Compiler, role: string, path: string[], spec: unknown, whole: unknown, lang = ctx.def.languages[0]): MarkerSegment[] {
  const source = fieldSource(ctx.def, role, path, spec, whole, lang);
  if (!source) return [];
  return 'literal' in source ? [{ text: source.literal }] : [{ element: source.element }];
}

/** The parties block in one language: per party a bold role label with the
 * name, then address, email and ids with language-specific labels. */
function partyBlocks(ctx: Compiler, lang: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const line = (segments: MarkerSegment[], gap: boolean) => { if (segments.length) blocks.push({ type: 'p', segments, gap }); };
  for (const [role, party] of Object.entries(ctx.def.parties)) {
    if (!isObject(party)) continue;
    const whole = party.filled_by;
    const field = (key: string) => sourceSegments(ctx, role, [key], party[key], whole, lang);
    const join = (parts: MarkerSegment[][], separator: string): MarkerSegment[] => parts.filter((part) => part.length)
      .flatMap((part, index) => [...(index ? [{ text: separator } as MarkerSegment] : []), ...part]);
    const label = pick(party.label, lang, ctx.def) || role;
    const heading: MarkerSegment[] = [{ text: label + ': ', bold: true }];
    const defined = party.signs_as ? [{ text: ' (' + (DEFINED_AS[lang] || DEFINED_AS.en).replace('%', pick(party.signs_as, lang, ctx.def)) + ')' }] : [];
    const identity = [...join([field('name'), field('legal_form'), field('brand')], ', '), ...defined];
    line([...heading, ...identity], blocks.length > 0);
    const addressSpec = party.address;
    const address = isAddressParts(addressSpec)
      ? join([
        sourceSegments(ctx, role, ['address', 'street'], addressSpec.street, whole, lang),
        join([sourceSegments(ctx, role, ['address', 'zip'], addressSpec.zip, whole, lang), sourceSegments(ctx, role, ['address', 'city'], addressSpec.city, whole, lang)], ' '),
        sourceSegments(ctx, role, ['address', 'country'], addressSpec.country, whole, lang),
      ], ', ')
      : field('address');
    const labelled = (key: string, segments: MarkerSegment[]) => {
      const spec = party[key];
      const custom = isObject(spec) && spec.label !== undefined ? pick(spec.label, lang, ctx.def) : '';
      if (segments.length) line([{ text: (custom || fieldLabel(key, lang)) + ': ' }, ...segments], false);
    };
    labelled('address', address);
    labelled('email', field('email'));
    labelled('vat_id', field('vat_id'));
    labelled('tax_id', field('tax_id'));
  }
  return blocks;
}

function bodyBlocks(ctx: Compiler, body: unknown, lang: string, startGap = false): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let gap = startGap;
  const take = () => { const value = gap && blocks.length > 0; gap = false; return value; };
  const list = (items: unknown[], numbered: boolean) => items.forEach((item, index) => blocks.push({
    type: 'li', marker: numbered ? index + 1 + '. ' : '- ', segments: textSegments(ctx, pick(item, lang, ctx.def)), gap: index === 0 && take(),
  }));
  const picked: unknown = isObject(body) ? (body[lang] ?? body[ctx.def.languages[0]]) : body;
  if (Array.isArray(picked)) {
    for (const item of picked) {
      if (typeof item === 'string') blocks.push(paragraph(ctx, item, take()));
      else if (isObject(item) && typeof item.p === 'string') blocks.push(paragraph(ctx, item.p, item.tight === true ? false : take()));
      else if (isObject(item) && Array.isArray(item.ul)) list(item.ul, false);
      else if (isObject(item) && Array.isArray(item.ol)) list(item.ol, true);
      gap = true;
    }
    return blocks;
  }
  for (const raw of String(picked ?? '').split('\n')) {
    const text = raw.trim();
    if (!text) { gap = true; continue; }
    if (text === '{{parties}}') {
      const parties = partyBlocks(ctx, lang);
      if (parties[0]) parties[0] = { ...parties[0], gap: take() } as MarkdownBlock;
      blocks.push(...parties);
      continue;
    }
    const bullet = text.match(/^-\s+(.*)$/);
    if (bullet) blocks.push({ type: 'li', marker: '- ', segments: textSegments(ctx, bullet[1]), gap: take() });
    else blocks.push(paragraph(ctx, text, take()));
  }
  return blocks;
}

const isLocalizedMap = (value: unknown) => isObject(value);

function signatureBlocks(ctx: Compiler): MarkdownBlock[] {
  const { def } = ctx;
  const roles = def.signatures.map(roleOf).filter(Boolean) as SigningRole[];
  const both = (key: string) => def.languages.map((lang) => fieldLabel(key, lang)).filter((value, index, all) => all.indexOf(value) === index).join(' / ');
  const joined = (role: string) => {
    const party = isObject(def.parties[role]) ? def.parties[role] : {};
    const label = party.signs_as ?? party.label ?? role;
    return def.languages.map((lang) => pick(label, lang, def)).filter((value, index, all) => value && all.indexOf(value) === index).join(' / ');
  };
  const nameSegments = (role: SigningRole): MarkerSegment[] => {
    const party = isObject(def.parties[role]) ? def.parties[role] : {};
    return sourceSegments(ctx, role, ['name'], party.name, party.filled_by) .length
      ? sourceSegments(ctx, role, ['name'], party.name, party.filled_by) : (role === 'signer' ? [{ element: 'name' }] : []);
  };
  if (def.layout === 'columns') {
    const rows: MarkdownBlock[] = [];
    for (let index = 0; index < roles.length; index += 2) {
      const cells = roles.slice(index, index + 2).map((role): MarkdownBlock[] => [
        { type: 'p', segments: [{ text: both('place_date') + ': ' }, { date: role }], gap: false },
        { type: 'p', segments: [{ signature: role }], gap: false },
        { type: 'p', segments: [...nameSegments(role), { text: ' (' + joined(role) + ')' }], gap: false },
      ]);
      rows.push({ type: 'row', cells, gap: false });
    }
    return rows;
  }
  const lang = def.languages[0];
  return roles.flatMap((role): MarkdownBlock[] => [
    { type: 'h4', text: joined(role), gap: true },
    { type: 'p', segments: [{ text: fieldLabel('name', lang) + ': ' }, ...nameSegments(role)], gap: false },
    { type: 'p', segments: [{ text: fieldLabel('date', lang) + ': ' }, { date: role }], gap: false },
    { type: 'p', segments: [{ text: fieldLabel('signature', lang) + ': ' }, { signature: role }], gap: false },
  ]);
}

export interface CompiledContract { title: string; blocks: MarkdownBlock[]; elements: DefinitionElement[] }

/** Compiles the definition into the blocks the PDF and the signing page
 * render. A `columns` layout lays each section out as a row with one cell
 * per language (a section whose heading and body are plain strings spans
 * the full width); a `single` layout renders the first language in one flow. */
export function compileDefinition(def: ContractDefinition): CompiledContract {
  const elements = definitionElements(def);
  // An element is referenced by its id; the data an item of a dropdown
  // carries is referenced as `id.key`.
  const ids = new Set(elements.flatMap((element) => [element.id, ...(element.items || []).flatMap((item) => Object.keys(item.data || {}).map((key) => element.id + '.' + key))]));
  const ctx: Compiler = { def, ids };
  const blocks: MarkdownBlock[] = [];
  for (const section of def.sections) {
    if (!isObject(section)) continue;
    const columns = def.layout === 'columns' && (isLocalizedMap(section.heading) || isLocalizedMap(section.body));
    const langs = columns ? def.languages : [def.languages[0]];
    const cells = langs.map((lang): MarkdownBlock[] => {
      const heading = pick(section.heading, lang, def);
      const content = bodyBlocks(ctx, section.body, lang, false);
      return [...(heading ? [{ type: 'h4', text: heading, gap: !columns && blocks.length > 0 } as MarkdownBlock] : []), ...content];
    }).filter((cell) => cell.length);
    if (!cells.length) continue;
    if (def.layout === 'columns') blocks.push({ type: 'row', cells, gap: false });
    else blocks.push(...cells[0].map((block, index) => (index === 0 && blocks.length ? { ...block, gap: true } : block)));
  }
  blocks.push(...signatureBlocks(ctx));
  return { title: definitionTitle(def), blocks, elements };
}

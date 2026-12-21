import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { liberationSerifRegular } from '../documents/fonts/liberationSerifRegular';
import { liberationSerifBold } from '../documents/fonts/liberationSerifBold';
import { realDate } from '../sponsorCrm/model';
import { validContractEmail } from '../db/sponsorContracts';
import { drawInk, type Ink } from './phoneSignature';
import { UnsupportedAgreementText } from './pdf';
import type { StudentFields } from './studentDetails';

/**
 * The one contract-template format: plain Markdown text with bracketed UI
 * markers written inline, exactly where each element belongs in the document.
 * The signing page renders an editable input at each field/dropdown marker,
 * inside the flow of the text; the PDF renders the submitted values at the
 * same positions. See the design note in the goal workspace
 * (markdown-ui-template-design-2026-12-19.md).
 */

export const MARKDOWN_FIELDS = ['name', 'address', 'email', 'project', 'tuition', 'deadline', 'company'] as const;
export type MarkdownField = (typeof MARKDOWN_FIELDS)[number];
export type MarkerParty = 'student' | 'instructor';

export type MarkerSegment =
  | { text: string }
  | { field: MarkdownField }
  | { dropdown: 'option' }
  | { signature: MarkerParty }
  | { date: MarkerParty };

export type MarkdownBlock =
  | { type: 'h3'; text: string; gap: boolean }
  | { type: 'h4'; text: string; gap: boolean }
  | { type: 'p'; text: string; gap: boolean }
  | { type: 'p'; segments: MarkerSegment[]; gap: boolean }
  | { type: 'ul'; items: string[]; gap: boolean }
  | { type: 'ol'; items: string[]; gap: boolean };

const MARKER = /\[(field|dropdown|signature|date):([a-z]+)\]/g;

const isValidMarker = (kind: string, name: string) => (kind === 'field' && (MARKDOWN_FIELDS as readonly string[]).includes(name))
  || (kind === 'dropdown' && name === 'option')
  || ((kind === 'signature' || kind === 'date') && (name === 'student' || name === 'instructor'));

/** Splits one source line into text runs and marker segments, in order.
 * No marker is mandatory, and a marker-shaped token with an unknown kind or
 * name is not a marker at all: it stays in the text run, so a typo remains
 * visible in the issued document instead of blocking or vanishing. */
export function lineSegments(line: string): MarkerSegment[] {
  const segments: MarkerSegment[] = [];
  let last = 0;
  for (const match of line.matchAll(MARKER)) {
    const [, kind, name] = match;
    if (!isValidMarker(kind, name)) continue;
    if (match.index > last) segments.push({ text: line.slice(last, match.index) });
    if (kind === 'field') segments.push({ field: name as MarkdownField });
    else if (kind === 'dropdown') segments.push({ dropdown: 'option' });
    else if (kind === 'signature') segments.push({ signature: name as MarkerParty });
    else segments.push({ date: name as MarkerParty });
    last = match.index + match[0].length;
  }
  if (last < line.length) segments.push({ text: line.slice(last) });
  return segments.length ? segments : [{ text: line }];
}

const paragraph = (line: string, gap: boolean): MarkdownBlock => {
  const segments = lineSegments(line);
  return segments.length === 1 && 'text' in segments[0] ? { type: 'p', text: line, gap } : { type: 'p', segments, gap };
};

/** Parses the Markdown source into the block shapes the signing page renders.
 * The source is line-oriented: one clause per line, blank lines between
 * blocks, "- " bullets, and numbered items after a line that ends with ":".
 * Each block records whether a blank line preceded it (gap), so the PDF
 * keeps the source's own spacing instead of spreading every line out. */
export function markdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let list: { type: 'ul' | 'ol'; items: string[]; gap: boolean } | null = null;
  const flush = () => { if (list) { blocks.push(list); list = null; } };
  let firstLine = true;
  let prevEndsColon = false;
  let gap = false;
  const takeGap = () => { const value = gap && blocks.length > 0; gap = false; return value; };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    // A blank line ends a list, but the "previous line ends with :" context
    // carries over it: the source puts a blank line between an intro line
    // like "6.5. Vesting:" and its numbered items.
    if (!line) { flush(); gap = true; continue; }
    if (firstLine) {
      blocks.push({ type: 'h3', text: line, gap: false });
      firstLine = false;
      prevEndsColon = line.endsWith(':');
      continue;
    }
    const bullet = line.match(/^-\s+(.*)$/);
    if (bullet) {
      if (list?.type !== 'ul') { flush(); list = { type: 'ul', items: [], gap: takeGap() }; }
      list.items.push(bullet[1]);
      prevEndsColon = false;
      continue;
    }
    const numbered = line.match(/^(\d+)\.\s+(.*)$/);
    if (numbered && line.length < 70 && !line.includes(':')) {
      flush();
      blocks.push({ type: 'h4', text: line, gap: takeGap() });
      prevEndsColon = false;
      continue;
    }
    if (line === 'Student Details') {
      flush();
      blocks.push({ type: 'h4', text: line, gap: takeGap() });
      prevEndsColon = false;
      continue;
    }
    if (numbered && (prevEndsColon || list?.type === 'ol')) {
      if (list?.type !== 'ol') { flush(); list = { type: 'ol', items: [], gap: takeGap() }; }
      list.items.push(numbered[2]);
      prevEndsColon = line.endsWith(':');
      continue;
    }
    flush();
    blocks.push(paragraph(line, takeGap()));
    prevEndsColon = line.endsWith(':');
  }
  flush();
  return blocks;
}

export interface MarkdownChoice { option: string; tuition: string }

export function markdownChoices(tuitionByOption: Record<string, string>): MarkdownChoice[] {
  return ['1', '2', '3'].map((n) => ({ option: 'Option ' + n, tuition: tuitionByOption[n] }));
}

const singleLine = (value: unknown, limit: number) => typeof value === 'string'
  && value.length <= limit && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value.trim() : '';

/** The field/dropdown markers a template text actually uses. No marker is
 * mandatory (see the format note at the top of this file), so validation
 * requires exactly the fields the template contains: a field with no marker
 * can never be submitted from the signing page, and requiring it dead-ends
 * the student — the 2026-12-21 test copy of the template without a project
 * field could never pass markdownDetails. */
export interface MarkdownUsedFields { fields: ReadonlySet<MarkdownField>; option: boolean }

export function markdownUsedFields(text: string): MarkdownUsedFields {
  const fields = new Set<MarkdownField>();
  let option = false;
  for (const match of text.matchAll(MARKER)) {
    const [, kind, name] = match;
    if (!isValidMarker(kind, name)) continue;
    if (kind === 'field') fields.add(name as MarkdownField);
    else if (kind === 'dropdown') option = true;
  }
  return { fields, option };
}

interface TemplateLike { countersigner: { email: string }; tuitionByOption: Record<string, string>; text: string }

/** Operator prefill at issue time. The address may be empty: the student
 * completes it on the signing page. Every other value is required only when
 * the template actually contains its marker; a field the template does not
 * use is stored empty. Name and email are always required: they identify
 * the signer, whatever the document shows. */
export function markdownPrefill(input: Record<string, unknown>, template: TemplateLike): StudentFields | undefined {
  const used = markdownUsedFields(template.text);
  const name = singleLine(input.name, 400);
  const address = input.address === undefined || input.address === '' ? '' : singleLine(input.address, 400);
  const addressInvalid = input.address !== undefined && input.address !== '' && !address;
  const email = singleLine(input.email, 254).toLowerCase();
  const project = used.fields.has('project') ? singleLine(input.project, 400) : '';
  const company = used.fields.has('company') ? singleLine(input.company, 400) : '';
  const optionNumber = used.option ? singleLine(input.option, 8) : '';
  const deadlineRaw = singleLine(input.deadline, 10);
  const deadline = used.fields.has('deadline') ? deadlineRaw
    : (deadlineRaw && realDate(deadlineRaw) ? deadlineRaw : '');
  if (!name || addressInvalid
    || (used.fields.has('project') && !project) || (used.fields.has('company') && !company)
    || !validContractEmail(email) || email === template.countersigner.email
    || (used.option && !/^[123]$/.test(optionNumber))
    || (used.fields.has('deadline') && !realDate(deadline))) return;
  const tuition = used.option ? template.tuitionByOption[optionNumber] : '';
  if (used.option && !tuition) return;
  if (input.tuition !== undefined && used.option && singleLine(input.tuition, 32) !== tuition) return;
  return { name, address, email, project, option: used.option ? 'Option ' + optionNumber : '', tuition, deadline, company };
}

/** The student's own submission on the signing page. A field is required
 * here only when the template contains its marker (this is where an address
 * left empty at issue time gets supplied); a field the template does not
 * use is stored empty and can never block the submission. The email must
 * be the invited signer's, and tuition follows the chosen option. The
 * payment deadline is NOT the student's to change: it is the one set at
 * issue time (lockedDeadline, from the operator prefill) and any deadline
 * in the submission is ignored. */
export function markdownDetails(input: unknown, choices: MarkdownChoice[], signerEmail: string, lockedDeadline: string | undefined, used: MarkdownUsedFields): StudentFields | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const raw = input as Record<string, unknown>;
  const value = (key: string) => typeof raw[key] === 'string' ? raw[key].trim() : '';
  const choice = used.option ? choices.find((item) => item.option === value('option')) : undefined;
  if (used.option && !choice) return;
  if (used.fields.has('deadline') && (!lockedDeadline || !realDate(lockedDeadline))) return;
  const details: StudentFields = {
    name: value('name'),
    address: value('address'),
    email: signerEmail,
    project: used.fields.has('project') ? value('project') : '',
    option: used.option ? choice!.option : '',
    tuition: used.option ? choice!.tuition : '',
    deadline: used.fields.has('deadline') ? lockedDeadline!
      : (lockedDeadline && realDate(lockedDeadline) ? lockedDeadline : ''),
    company: used.fields.has('company') ? value('company') : '',
  };
  if (used.fields.has('email') && value('email').toLowerCase() !== signerEmail.toLowerCase()) return;
  const required = [details.name, details.email];
  if (used.fields.has('address')) required.push(details.address);
  if (used.fields.has('project')) required.push(details.project);
  if (used.fields.has('company')) required.push(details.company);
  if (used.option) required.push(details.option, details.tuition);
  if (used.fields.has('deadline')) required.push(details.deadline);
  if (required.some((entry) => !entry)) return;
  const entries = [details.name, details.address, details.email, details.project, details.option, details.tuition, details.deadline, details.company];
  if (entries.some((entry) => entry.length > 160 || /[\x00-\x1f\x7f]/.test(entry))) return;
  return details;
}

export interface MarkdownSignature { name?: string; ink?: Ink; date?: string }
export type MarkdownSignatures = Partial<Record<MarkerParty, MarkdownSignature>>;

/** The signature area matches the form-field flow (signedRecipientPdf): a
 * long rule the full width of a paper form's signature line, and room above
 * it for the drawn signature at the size a signer actually draws. */
const SIGNATURE_WIDTH = 230;
const RULE_WIDTH = 230;
const SIGNATURE_BOX_HEIGHT = 42;
const SIGNATURE_SPACE_BEFORE = 32;

interface Atom {
  advance: number;
  word?: string;
  signature?: MarkerParty;
  rule?: boolean;
}

interface Placement { page: PDFPage; x: number; y: number; signature?: MarkerParty; rule?: boolean }

export interface SignatureInkTransform { scale: number; width: number; height: number; minX: number; maxY: number }

/** Fits a drawn signature into the signature box by its own bounding box:
 * however much of the 600x200 pad the signer used, the ink renders
 * SIGNATURE_BOX_HEIGHT tall (or SIGNATURE_WIDTH wide, whichever binds
 * first), sitting on the rule — the size the form-field flow produces in
 * signedRecipientPdf, where the field rectangle does the same job. */
export function signatureInkTransform(ink: Ink): SignatureInkTransform {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const stroke of ink) for (const [a, b] of stroke) {
    if (a < minX) minX = a;
    if (a > maxX) maxX = a;
    if (b < minY) minY = b;
    if (b > maxY) maxY = b;
  }
  const inkWidth = Math.max(maxX - minX, 1);
  const inkHeight = Math.max(maxY - minY, 1);
  const scale = Math.min((SIGNATURE_WIDTH - 8) / inkWidth, SIGNATURE_BOX_HEIGHT / inkHeight, 1.5);
  return { scale, width: inkWidth * scale, height: inkHeight * scale, minX, maxY };
}

function atomsForSegments(
  segments: MarkerSegment[], values: StudentFields, signatures: MarkdownSignatures,
  font: PDFFont, size: number, maxWidth: number, drawn: string[],
): Atom[] {
  const atoms: Atom[] = [];
  const words = (text: string) => {
    drawn.push(text);
    for (const part of text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) { atoms.push({ advance: font.widthOfTextAtSize(' ', size) }); continue; }
      if (font.widthOfTextAtSize(part, size) <= maxWidth) { atoms.push({ advance: font.widthOfTextAtSize(part, size), word: part }); continue; }
      for (const char of part) atoms.push({ advance: font.widthOfTextAtSize(char, size), word: char });
    }
  };
  for (const segment of segments) {
    if ('text' in segment) words(segment.text);
    else if ('field' in segment) words(values[segment.field] || '');
    else if ('dropdown' in segment) words(values.option);
    else if ('date' in segment) {
      const date = signatures[segment.date]?.date || '';
      if (date) words(date);
      else atoms.push({ advance: RULE_WIDTH, rule: true });
    } else if ('signature' in segment) atoms.push({ advance: SIGNATURE_WIDTH, signature: segment.signature });
  }
  return atoms;
}

/** Renders the agreement from its Markdown source: submitted (or prefilled)
 * values at the field and dropdown markers, signing dates at the date
 * markers, and ink or "/s/ name" at the signature markers (a blank rule
 * while a party has not signed). Throws UnsupportedAgreementText when the
 * serif fonts cannot render a character. */
export async function renderMarkdownPdf(
  title: string, sourceText: string, values: StudentFields, signatures: MarkdownSignatures = {},
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(Buffer.from(liberationSerifRegular, 'base64'), { subset: true });
  const bold = await pdf.embedFont(Buffer.from(liberationSerifBold, 'base64'), { subset: true });
  const drawn: string[] = [title];
  for (const party of ['student', 'instructor'] as const) {
    const signature = signatures[party];
    if (signature?.name) drawn.push('/s/ ' + signature.name);
    if (signature?.date) drawn.push(signature.date);
  }
  const blocks = markdownBlocks(sourceText);
  // Measure every atom first so the character check covers the whole render.
  interface Row { atoms: Atom[]; face: PDFFont; size: number; indent: number; signatureRow: boolean; gapBefore: boolean }
  const rows: Row[] = [];
  const buildRow = (segments: MarkerSegment[], face: PDFFont, size: number, indent: number, gapBefore = false): Row => {
    const atoms = atomsForSegments(segments, values, signatures, face, size, 495 - indent, drawn);
    return { atoms, face, size, indent, signatureRow: atoms.some((atom) => atom.signature), gapBefore };
  };
  for (const block of blocks) {
    if (block.type === 'h3') rows.push(buildRow([{ text: block.text }], bold, 12, 0, block.gap));
    else if (block.type === 'h4') rows.push(buildRow([{ text: block.text }], bold, 11.5, 0, block.gap));
    else if (block.type === 'ul') block.items.forEach((item, index) => rows.push(buildRow([{ text: '- ' }, ...lineSegments(item)], font, 10.5, 12, index === 0 && block.gap)));
    else if (block.type === 'ol') block.items.forEach((item, index) => rows.push(buildRow([{ text: (index + 1) + '. ' }, ...lineSegments(item)], font, 10.5, 12, index === 0 && block.gap)));
    else if ('segments' in block) rows.push(buildRow(block.segments, font, 10.5, 0, block.gap));
    else rows.push(buildRow([{ text: block.text }], font, 10.5, 0, block.gap));
  }
  const regular = new Set(font.getCharacterSet());
  const headings = new Set(bold.getCharacterSet());
  if ([...drawn.join('')].some((char) => !regular.has(char.codePointAt(0)!) || !headings.has(char.codePointAt(0)!))) {
    throw new UnsupportedAgreementText('The agreement uses characters the PDF font cannot render.');
  }
  // Measure each row with the same atom flow the draw pass uses, so a
  // signature party's block (heading, name lines, date line, signature line)
  // can be kept together on one page: a block that does not fit in the
  // space left moves to the next page whole, instead of stranding its
  // heading at a page bottom the way the v3 render did.
  const wrappedLines = (row: Row): number => {
    let x = 50 + row.indent;
    const maxX = 50 + 495;
    let lines = 1;
    let rowStart = true;
    for (const atom of row.atoms) {
      if (!atom.word && !atom.signature && !atom.rule) {
        if (!rowStart) x += atom.advance;
        continue;
      }
      if (x + atom.advance > maxX && !rowStart) { lines += 1; x = 50 + row.indent; rowStart = true; }
      x += atom.advance;
      rowStart = false;
    }
    return lines;
  };
  const rowHeight = (row: Row) => (row.gapBefore ? 6 : 0)
    + (row.signatureRow ? SIGNATURE_SPACE_BEFORE : 0) + wrappedLines(row) * (row.size + 4);
  const keepTogether = new Map<number, number>();
  rows.forEach((row, index) => {
    if (!row.signatureRow) return;
    let start = index;
    for (let back = index - 1; back >= 0 && index - back <= 8; back -= 1) {
      if (rows[back].signatureRow) break;
      start = back;
      if (rows[back].gapBefore) break;
    }
    let height = 0;
    for (let i = start; i <= index; i += 1) height += rowHeight(rows[i]);
    if (height <= 790 - 60) keepTogether.set(start, Math.max(keepTogether.get(start) || 0, height));
  });
  let page = pdf.addPage([595.28, 841.89]);
  let y = 790;
  pdf.setTitle(title);
  pdf.setSubject('Electronic signing agreement');
  const placements: Placement[] = [];
  const newPage = () => { page = pdf.addPage([595.28, 841.89]); y = 790; };
  const writeTitle = () => {
    page.drawText(title, { x: 50, y, font: bold, size: 14 });
    y -= 20;
  };
  writeTitle();
  for (const [index, row] of rows.entries()) {
    const keep = keepTogether.get(index);
    if (keep !== undefined && y - keep < 60) newPage();
    if (row.gapBefore) { y -= 6; if (y < 60) newPage(); }
    if (row.signatureRow) {
      if (y - SIGNATURE_SPACE_BEFORE - (row.size + 4) < 60) newPage();
      y -= SIGNATURE_SPACE_BEFORE;
    }
    const lineHeight = row.size + 4;
    let x = 50 + row.indent;
    const maxX = 50 + 495;
    let rowStart = true;
    const newline = () => { y -= lineHeight; if (y < 60) newPage(); x = 50 + row.indent; rowStart = true; };
    for (const atom of row.atoms) {
      if (!atom.word && !atom.signature && !atom.rule) {
        if (!rowStart) x += atom.advance;
        continue;
      }
      if (x + atom.advance > maxX && !rowStart) newline();
      if (atom.word) page.drawText(atom.word, { x, y, font: row.face, size: row.size });
      else placements.push({ page, x, y, signature: atom.signature, rule: atom.rule });
      x += atom.advance;
      rowStart = false;
    }
    y -= lineHeight;
    if (y < 60) newPage();
  }
  for (const placement of placements) {
    if (placement.rule) {
      placement.page.drawLine({ start: { x: placement.x, y: placement.y - 2 }, end: { x: placement.x + RULE_WIDTH, y: placement.y - 2 }, thickness: 0.7, color: rgb(0.4, 0.4, 0.4) });
      continue;
    }
    const signature = placement.signature ? signatures[placement.signature] : undefined;
    const ruleY = placement.y - 2;
    placement.page.drawLine({ start: { x: placement.x, y: ruleY }, end: { x: placement.x + SIGNATURE_WIDTH, y: ruleY }, thickness: 0.7, color: rgb(0.4, 0.4, 0.4) });
    if (signature?.ink) {
      const transform = signatureInkTransform(signature.ink);
      drawInk(placement.page, signature.ink, placement.x + 4 - transform.minX * transform.scale, ruleY + transform.maxY * transform.scale, transform.scale);
    } else if (signature?.name) {
      placement.page.drawText('/s/ ' + signature.name, { x: placement.x + 4, y: placement.y, font, size: 10.5 });
    }
  }
  return pdf.save();
}

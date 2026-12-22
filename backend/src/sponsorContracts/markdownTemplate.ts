import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { liberationSerifRegular } from '../documents/fonts/liberationSerifRegular';
import { liberationSerifBold } from '../documents/fonts/liberationSerifBold';
import { validContractEmail } from '../db/sponsorContracts';
import { drawInk, type Ink } from './phoneSignature';
import { UnsupportedAgreementText } from './pdf';

/**
 * The one contract-template format: plain Markdown text with bracketed UI
 * markers written inline, exactly where each element belongs in the document.
 * The signing page renders an editable input at each field/dropdown marker,
 * inside the flow of the text; the PDF renders the submitted values at the
 * same positions. See the design note in the goal workspace
 * (markdown-ui-template-design-2026-12-19.md).
 */

/** The values an agreement carries, keyed by the field names its template
 * declares with [field:name] markers. `name` and `email` identify the signer
 * and are always present; `option` and `tuition` appear when the template
 * uses the option dropdown. Nothing else is predefined. */
export type AgreementValues = Record<string, string>;
export type MarkerParty = 'student' | 'instructor';

export type MarkerSegment =
  | { text: string; bold?: true }
  | { field: string; fixed?: true }
  | { dropdown: 'option' }
  | { signature: MarkerParty }
  | { date: MarkerParty };

export type MarkdownBlock =
  | { type: 'h3'; text: string; gap: boolean }
  | { type: 'h4'; text: string; gap: boolean }
  | { type: 'p'; text: string; gap: boolean }
  | { type: 'p'; segments: MarkerSegment[]; gap: boolean }
  | { type: 'ul'; items: string[]; gap: boolean }
  | { type: 'ol'; items: string[]; gap: boolean }
  | { type: 'row'; cells: MarkdownBlock[][]; gap: boolean };

/** A field marker is [field:key] (the signer completes it unless the
 * operator filled it) or [field:key:fixed] (the operator sets it at issue
 * time and the signer cannot change it). */
const MARKER = /\[(field|dropdown|signature|date):([A-Za-z][A-Za-z0-9]*)(:fixed)?\]/g;

const isValidMarker = (kind: string, name: string, fixed: string | undefined) => (kind === 'field')
  || (!fixed && kind === 'dropdown' && name === 'option')
  || (!fixed && (kind === 'signature' || kind === 'date') && (name === 'student' || name === 'instructor'));

/** Splits plain text into runs, marking **bold** spans. */
function textRuns(text: string): MarkerSegment[] {
  const runs: MarkerSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(/\*\*(.+?)\*\*/g)) {
    if (match.index > last) runs.push({ text: text.slice(last, match.index) });
    runs.push({ text: match[1], bold: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last) });
  return runs;
}

/** Splits one source line into text runs and marker segments, in order.
 * Any [field:key] is a field the template declares; a marker-shaped token
 * of another kind or with a malformed name is not a marker at all: it stays
 * in the text run, so a typo remains visible in the issued document instead
 * of blocking or vanishing. */
export function lineSegments(line: string): MarkerSegment[] {
  const segments: MarkerSegment[] = [];
  let last = 0;
  for (const match of line.matchAll(MARKER)) {
    const [, kind, name, fixed] = match;
    if (!isValidMarker(kind, name, fixed)) continue;
    if (match.index > last) segments.push(...textRuns(line.slice(last, match.index)));
    if (kind === 'field') segments.push(fixed ? { field: name, fixed: true } : { field: name });
    else if (kind === 'dropdown') segments.push({ dropdown: 'option' });
    else if (kind === 'signature') segments.push({ signature: name as MarkerParty });
    else segments.push({ date: name as MarkerParty });
    last = match.index + match[0].length;
  }
  if (last < line.length) segments.push(...textRuns(line.slice(last)));
  return segments.length ? segments : [{ text: line }];
}

const paragraph = (line: string, gap: boolean): MarkdownBlock => {
  const segments = lineSegments(line);
  return segments.length === 1 && 'text' in segments[0] && !segments[0].bold ? { type: 'p', text: line, gap } : { type: 'p', segments, gap };
};

/** Parses one flow of Markdown source into the block shapes the signing page
 * renders. The source is line-oriented: one clause per line, blank lines
 * between blocks, "- " bullets. Each block records whether a blank line
 * preceded it (gap), so the PDF keeps the source's own spacing.
 *
 * Plain flow (a whole single-column document) infers structure from the
 * line shapes: the first line is the title, short numbered lines are
 * headings, numbered lines after a line ending in ":" are a list. A cell of
 * a paired row (explicit) infers nothing: a line starting "# " is a
 * heading, every other line is a paragraph. */
function flowBlocks(text: string, explicit: boolean): MarkdownBlock[] {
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
    if (explicit) {
      const heading = line.match(/^#\s+(.*)$/);
      const bullet = line.match(/^-\s+(.*)$/);
      if (heading) { flush(); blocks.push({ type: 'h4', text: heading[1], gap: takeGap() }); continue; }
      if (bullet) {
        if (list?.type !== 'ul') { flush(); list = { type: 'ul', items: [], gap: takeGap() }; }
        list.items.push(bullet[1]);
        continue;
      }
      flush();
      blocks.push(paragraph(line, takeGap()));
      continue;
    }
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

const ROW_SEPARATOR = '===';
const CELL_SEPARATOR = '|||';

/** Parses the Markdown source. A source with `===` / `|||` separator lines
 * is a table of rows: `===` ends a row, `|||` ends a cell within it, so
 * `German ||| English` pairs are written as two cells of one row (the PDF
 * and the signing page lay a row's cells side by side, columns equal
 * width, and never split a row across pages). A source without separators
 * is one flowing column. */
export function markdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split('\n');
  if (!lines.some((line) => [ROW_SEPARATOR, CELL_SEPARATOR].includes(line.trim()))) return flowBlocks(text, false);
  const rows: string[][][] = [[[]]];
  for (const line of lines) {
    const mark = line.trim();
    if (mark === ROW_SEPARATOR) rows.push([[]]);
    else if (mark === CELL_SEPARATOR) rows[rows.length - 1].push([]);
    else rows[rows.length - 1].at(-1)!.push(line);
  }
  return rows
    .map((cells) => cells.map((cell) => flowBlocks(cell.join('\n'), true)).filter((cell) => cell.length))
    .filter((cells) => cells.length)
    .map((cells): MarkdownBlock => ({ type: 'row', cells, gap: false }));
}

/** Rows hold at most this many side-by-side cells. */
export const MAX_CELLS = 2;

export interface MarkdownChoice { option: string; tuition: string }

/** The option dropdown's choices, from the template's optional
 * tuition-per-option map (keys are the option numbers). */
export function markdownChoices(tuitionByOption: Record<string, string>): MarkdownChoice[] {
  return Object.keys(tuitionByOption).sort().map((n) => ({ option: 'Option ' + n, tuition: tuitionByOption[n] }));
}

const singleLine = (value: unknown, limit: number) => typeof value === 'string'
  && value.length <= limit && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value.trim() : '';

/** The fields and features a template text actually declares. Nothing is
 * mandatory: a template declares exactly the fields it needs, and the
 * system fills, validates and renders exactly those. `fixed` are the
 * fields the operator sets at issue time; `option` is the dropdown. */
export interface MarkdownUsedFields { fields: ReadonlySet<string>; fixed: ReadonlySet<string>; option: boolean }

export function markdownUsedFields(text: string): MarkdownUsedFields {
  const fields = new Set<string>();
  const fixed = new Set<string>();
  let option = false;
  for (const match of text.matchAll(MARKER)) {
    const [, kind, name, isFixed] = match;
    if (!isValidMarker(kind, name, isFixed)) continue;
    if (kind === 'field') { fields.add(name); if (isFixed) fixed.add(name); }
    else if (kind === 'dropdown') option = true;
  }
  return { fields, fixed, option };
}

interface TemplateLike { countersigner: { email: string }; tuitionByOption: Record<string, string>; text: string }

/** Whether `tuition` is derived from the option dropdown rather than typed. */
const derivedTuition = (used: MarkdownUsedFields) => used.option;

/** The field values a template declares, apart from the signer's name and
 * email, that are entered as text. */
const textFields = (used: MarkdownUsedFields) => [...used.fields]
  .filter((key) => !['name', 'email'].includes(key) && !(derivedTuition(used) && key === 'tuition'));

/** Operator prefill at issue time. Name and email identify the signer and
 * are always required. Every other declared field may be left empty for the
 * signer to complete on the signing page, except a :fixed field, which only
 * the operator can set. With the option dropdown, the option must be one the
 * template defines and tuition follows it. Keys the template does not
 * declare are ignored. */
export function markdownPrefill(input: Record<string, unknown>, template: TemplateLike): AgreementValues | undefined {
  const used = markdownUsedFields(template.text);
  const name = singleLine(input.name, 400);
  const email = singleLine(input.email, 254).toLowerCase();
  if (!name || !validContractEmail(email) || email === template.countersigner.email) return;
  const values: AgreementValues = { name, email };
  for (const key of textFields(used)) {
    const raw = input[key];
    const value = raw === undefined || raw === '' ? '' : singleLine(raw, 400);
    if (raw !== undefined && raw !== '' && !value) return;
    if (used.fixed.has(key) && !value) return;
    values[key] = value;
  }
  if (used.option) {
    const optionNumber = singleLine(input.option, 8);
    const tuition = Object.hasOwn(template.tuitionByOption, optionNumber) ? template.tuitionByOption[optionNumber] : '';
    if (!tuition) return;
    if (input.tuition !== undefined && singleLine(input.tuition, 32) !== tuition) return;
    values.option = 'Option ' + optionNumber;
    values.tuition = tuition;
  }
  return values;
}

/** Stand-in values for rendering a template without issuing it: the signer
 * identity, a sample for every :fixed field and the first option. Fields
 * the signer completes stay blank, as in a freshly issued draft. */
export function markdownProofValues(template: TemplateLike): AgreementValues {
  const used = markdownUsedFields(template.text);
  const values: AgreementValues = { name: 'Proof Signer', email: 'proof@example.test' };
  for (const key of textFields(used)) values[key] = used.fixed.has(key) ? 'Proof ' + key : '';
  const first = markdownChoices(template.tuitionByOption)[0];
  if (used.option && first) { values.option = first.option; values.tuition = first.tuition; }
  return values;
}

/** The signer's own submission on the signing page. Every declared field is
 * required and is the signer's to complete, except a :fixed field (the
 * operator's value from issue time, `prefilled`, always wins) and the
 * derived ones: email is the invited signer's, tuition follows the chosen
 * option. Keys the template does not declare are ignored. */
export function markdownDetails(input: unknown, choices: MarkdownChoice[], signerEmail: string, prefilled: AgreementValues | undefined, used: MarkdownUsedFields): AgreementValues | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const raw = input as Record<string, unknown>;
  const value = (key: string) => typeof raw[key] === 'string' ? raw[key].trim() : '';
  const details: AgreementValues = { name: value('name'), email: signerEmail };
  if (used.fields.has('email') && value('email').toLowerCase() !== signerEmail.toLowerCase()) return;
  for (const key of textFields(used)) details[key] = used.fixed.has(key) ? prefilled?.[key] || '' : value(key);
  if (used.option) {
    const choice = choices.find((item) => item.option === value('option'));
    if (!choice) return;
    details.option = choice.option;
    details.tuition = choice.tuition;
  }
  const entries = Object.values(details);
  if (entries.some((entry) => !entry || entry.length > 160 || /[\x00-\x1f\x7f]/.test(entry))) return;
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
  bold?: boolean;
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
  segments: MarkerSegment[], values: AgreementValues, signatures: MarkdownSignatures,
  fonts: { face: PDFFont; bold: PDFFont }, size: number, maxWidth: number, drawn: string[],
): Atom[] {
  const atoms: Atom[] = [];
  const words = (text: string, bold = false) => {
    const font = bold ? fonts.bold : fonts.face;
    drawn.push(text);
    for (const part of text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) { atoms.push({ advance: font.widthOfTextAtSize(' ', size) }); continue; }
      if (font.widthOfTextAtSize(part, size) <= maxWidth) { atoms.push({ advance: font.widthOfTextAtSize(part, size), word: part, bold }); continue; }
      for (const char of part) atoms.push({ advance: font.widthOfTextAtSize(char, size), word: char, bold });
    }
  };
  for (const segment of segments) {
    if ('text' in segment) words(segment.text, segment.bold);
    else if ('field' in segment) words(values[segment.field] || '');
    else if ('dropdown' in segment) words(values.option || '');
    else if ('date' in segment) {
      const date = signatures[segment.date]?.date || '';
      if (date) words(date);
      else atoms.push({ advance: RULE_WIDTH, rule: true });
    } else if ('signature' in segment) atoms.push({ advance: SIGNATURE_WIDTH, signature: segment.signature });
  }
  return atoms;
}

interface Row { atoms: Atom[]; face: PDFFont; size: number; lead: number; indent: number; width: number; signatureRow: boolean; gapBefore: boolean }

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const TOP = 790;
const BOTTOM = 60;
const LEFT = 50;
const CONTENT_WIDTH = 495;
const COLUMN_GAP = 18;

/** Renders the agreement from its Markdown source: submitted (or prefilled)
 * values at the field and dropdown markers, signing dates at the date
 * markers, and ink or "/s/ name" at the signature markers (a blank rule
 * while a party has not signed). A source written as rows of cells lays
 * each row's cells out side by side as a table, with the same value shown
 * wherever a field appears and no row split across pages. Throws
 * UnsupportedAgreementText when the serif fonts cannot render a character
 * or a row is taller than a page. */
export async function renderMarkdownPdf(
  title: string, sourceText: string, values: AgreementValues, signatures: MarkdownSignatures = {},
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
  const table = blocks.some((block) => block.type === 'row');
  // A table packs more text per line: smaller type, tighter leading.
  const body = table ? 8.5 : 10.5;
  const h3 = table ? 9.5 : 12;
  const h4 = table ? 9.5 : 11.5;
  const leadFor = (size: number) => table ? size * 1.3 : size + 4;
  // Measure every atom first so the character check covers the whole render.
  const buildRows = (cell: MarkdownBlock[], width: number): Row[] => {
    const rows: Row[] = [];
    const add = (segments: MarkerSegment[], face: PDFFont, size: number, indent: number, gapBefore = false) => {
      const atoms = atomsForSegments(segments, values, signatures, { face, bold }, size, width - indent, drawn);
      rows.push({ atoms, face, size, lead: leadFor(size), indent, width, signatureRow: atoms.some((atom) => atom.signature), gapBefore });
    };
    for (const block of cell) {
      if (block.type === 'row') continue;
      if (block.type === 'h3') add([{ text: block.text }], bold, h3, 0, block.gap);
      else if (block.type === 'h4') add([{ text: block.text }], bold, h4, 0, block.gap);
      else if (block.type === 'ul') block.items.forEach((item, index) => add([{ text: '- ' }, ...lineSegments(item)], font, body, 12, index === 0 && block.gap));
      else if (block.type === 'ol') block.items.forEach((item, index) => add([{ text: (index + 1) + '. ' }, ...lineSegments(item)], font, body, 12, index === 0 && block.gap));
      else if ('segments' in block) add(block.segments, font, body, 0, block.gap);
      else add([{ text: block.text }], font, body, 0, block.gap);
    }
    return rows;
  };
  // A table is a list of rows of side-by-side cells (one cell spans the
  // full width); a plain document is one full-width cell.
  const layout = !table ? [[{ x: LEFT, rows: buildRows(blocks, CONTENT_WIDTH) }]] : blocks.flatMap((block) => block.type !== 'row' ? [] : [
    block.cells.map((cell, index, cells) => {
      const width = (CONTENT_WIDTH - COLUMN_GAP * (cells.length - 1)) / cells.length;
      return { x: LEFT + index * (width + COLUMN_GAP), rows: buildRows(cell, width) };
    })]);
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
    let x = row.indent;
    let lines = 1;
    let rowStart = true;
    for (const atom of row.atoms) {
      if (!atom.word && !atom.signature && !atom.rule) {
        if (!rowStart) x += atom.advance;
        continue;
      }
      if (x + atom.advance > row.width && !rowStart) { lines += 1; x = row.indent; rowStart = true; }
      x += atom.advance;
      rowStart = false;
    }
    return lines;
  };
  const rowHeight = (row: Row) => (row.gapBefore ? 6 : 0)
    + (row.signatureRow ? SIGNATURE_SPACE_BEFORE : 0) + wrappedLines(row) * row.lead;
  const cellHeight = (rows: Row[]) => rows.reduce((sum, row) => sum + rowHeight(row), 0);
  const keepTogetherFor = (rows: Row[]) => {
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
      if (height <= TOP - BOTTOM) keepTogether.set(start, Math.max(keepTogether.get(start) || 0, height));
    });
    return keepTogether;
  };
  let page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = TOP;
  pdf.setTitle(title);
  pdf.setSubject('Electronic signing agreement');
  const placements: Placement[] = [];
  const newPage = () => { page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]); y = TOP; };
  const titleSize = Math.min(14, CONTENT_WIDTH / bold.widthOfTextAtSize(title, 1));
  page.drawText(title, { x: LEFT, y, font: bold, size: titleSize });
  y -= 20;
  /** Draws one cell's rows from the current y. With `paginate` a row that
   * runs past the page bottom continues on a new page; without it the
   * caller has already checked that the whole cell fits. */
  const drawCell = (rows: Row[], x0: number, paginate: boolean) => {
    const keepTogether = paginate ? keepTogetherFor(rows) : new Map<number, number>();
    for (const [index, row] of rows.entries()) {
      const keep = keepTogether.get(index);
      if (keep !== undefined && y - keep < BOTTOM) newPage();
      if (row.gapBefore) { y -= 6; if (paginate && y < BOTTOM) newPage(); }
      if (row.signatureRow) {
        if (paginate && y - SIGNATURE_SPACE_BEFORE - row.lead < BOTTOM) newPage();
        y -= SIGNATURE_SPACE_BEFORE;
      }
      let x = x0 + row.indent;
      const maxX = x0 + row.width;
      let rowStart = true;
      const newline = () => { y -= row.lead; if (paginate && y < BOTTOM) newPage(); x = x0 + row.indent; rowStart = true; };
      for (const atom of row.atoms) {
        if (!atom.word && !atom.signature && !atom.rule) {
          if (!rowStart) x += atom.advance;
          continue;
        }
        if (x + atom.advance > maxX && !rowStart) newline();
        if (atom.word) page.drawText(atom.word, { x, y, font: atom.bold ? bold : row.face, size: row.size });
        else placements.push({ page, x, y, signature: atom.signature, rule: atom.rule });
        x += atom.advance;
        rowStart = false;
      }
      y -= row.lead;
      if (paginate && y < BOTTOM) newPage();
    }
  };
  for (const cells of layout) {
    if (cells.length === 1) { drawCell(cells[0].rows, cells[0].x, true); continue; }
    const height = Math.max(...cells.map((cell) => cellHeight(cell.rows)));
    if (height > TOP - BOTTOM) throw new UnsupportedAgreementText('A row of the agreement is taller than one page.');
    if (y - height < BOTTOM) newPage();
    const top = y;
    for (const cell of cells) { y = top; drawCell(cell.rows, cell.x, false); }
    const rule = { thickness: 0.5, color: rgb(0.73, 0.73, 0.73) };
    for (const cell of cells.slice(1)) {
      const x = cell.x - COLUMN_GAP / 2;
      page.drawLine({ start: { x, y: top + 8 }, end: { x, y: top - height + 8 }, ...rule });
    }
    y = top - height - 3;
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
      placement.page.drawText('/s/ ' + signature.name, { x: placement.x + 4, y: placement.y, font, size: body });
    }
  }
  return pdf.save();
}

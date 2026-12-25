import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { liberationSerifRegular } from '../documents/fonts/liberationSerifRegular';
import { liberationSerifBold } from '../documents/fonts/liberationSerifBold';
import { drawInk, type Ink } from './phoneSignature';
import { UnsupportedAgreementText } from './pdf';
import { compileDefinition, type AgreementValues, type ContractDefinition, type MarkdownBlock, type MarkerSegment, type SigningRole } from './contractDefinition';

/** Renders a compiled contract definition (contractDefinition.ts) to PDF:
 * submitted (or prefilled) values at the element references, signing dates
 * at the date references and ink or "/s/ name" at the signature references
 * (a blank rule while a party has not signed). */
export interface MarkdownSignature { name?: string; ink?: Ink; date?: string }
export type MarkdownSignatures = Partial<Record<SigningRole, MarkdownSignature>>;

/** The signature area matches the form-field flow (signedRecipientPdf): a
 * long rule the full width of a paper form's signature line, and room above
 * it for the drawn signature at the size a signer actually draws. */
const SIGNATURE_WIDTH = 230;
const RULE_WIDTH = 230;
const SIGNATURE_BOX_HEIGHT = 42;
const SIGNATURE_SPACE_BEFORE = 32;
/** The fill-in line of an element nobody has completed yet. */
const BLANK_WIDTH = 110;

interface Atom {
  advance: number;
  word?: string;
  bold?: boolean;
  signature?: SigningRole;
  /** Width of a blank rule to draw. */
  rule?: number;
}

interface Placement { page: PDFPage; x: number; y: number; signature?: SigningRole; rule?: number }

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
  blanks: Set<string>, dateRule: number,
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
    else if ('element' in segment) {
      const value = values[segment.element] || '';
      if (!value && blanks.has(segment.element)) atoms.push({ advance: BLANK_WIDTH, rule: BLANK_WIDTH });
      else words(value);
    }
    else if ('date' in segment) {
      const date = signatures[segment.date]?.date || '';
      if (date) words(date);
      else atoms.push({ advance: dateRule, rule: dateRule });
    } else if ('signature' in segment) atoms.push({ advance: SIGNATURE_WIDTH, signature: segment.signature });
  }
  return atoms;
}

interface Row { atoms: Atom[]; face: PDFFont; size: number; lead: number; indent: number; width: number; signatureRow: boolean; centered?: boolean; gapBefore: boolean }

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const TOP = 790;
const BOTTOM = 60;
const LEFT = 50;
const CONTENT_WIDTH = 495;
const COLUMN_GAP = 18;
const ROW_GAP = 6;

/** Renders a contract definition: submitted (or prefilled) values at the
 * element references (a blank rule where nothing is filled in yet), signing
 * dates at the date references, and ink or "/s/ name" at the signature
 * references (a blank rule while a party has not signed). A columns layout
 * lays each section out as a row of side-by-side cells, with the same value
 * shown wherever an element appears and no row split across pages. Throws
 * UnsupportedAgreementText when the serif fonts cannot render a character
 * or a row is taller than a page. */
export async function renderDefinitionPdf(
  definition: ContractDefinition, values: AgreementValues, signatures: MarkdownSignatures = {},
): Promise<Uint8Array> {
  const { title, blocks, elements } = compileDefinition(definition);
  const blanks = new Set(elements.map((element) => element.id));
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(Buffer.from(liberationSerifRegular, 'base64'), { subset: true });
  const bold = await pdf.embedFont(Buffer.from(liberationSerifBold, 'base64'), { subset: true });
  const drawn: string[] = [title];
  for (const party of ['signer', 'countersigner'] as const) {
    const signature = signatures[party];
    if (signature?.name) drawn.push('/s/ ' + signature.name);
    if (signature?.date) drawn.push(signature.date);
  }
  const table = blocks.some((block) => block.type === 'row');
  // A table packs more text per line: smaller type, tighter leading.
  const body = table ? 8.5 : 10.5;
  const h4 = table ? 9.5 : 11.5;
  const leadFor = (size: number) => table ? size * 1.3 : size + 4;
  // Measure every atom first so the character check covers the whole render.
  const buildRows = (cell: MarkdownBlock[], width: number): Row[] => {
    const rows: Row[] = [];
    const add = (segments: MarkerSegment[], face: PDFFont, size: number, indent: number, gapBefore = false) => {
      const atoms = atomsForSegments(segments, values, signatures, { face, bold }, size, width - indent, drawn, blanks, table ? BLANK_WIDTH : RULE_WIDTH);
      rows.push({ atoms, face, size, lead: leadFor(size), indent, width, signatureRow: atoms.some((atom) => atom.signature), gapBefore });
    };
    for (const block of cell) {
      if (block.type === 'row') continue;
      if (block.type === 'h4') add([{ text: block.text }], bold, h4, 0, block.gap);
      else if (block.type === 'li') add([{ text: block.marker }, ...block.segments], font, body, 12, block.gap);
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
  // Full-width lines above the first pair of columns are the subtitle.
  const firstPair = layout.findIndex((cells) => cells.length > 1);
  for (const cells of layout.slice(0, Math.max(firstPair, 0))) for (const row of cells[0].rows) row.centered = true;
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
  const titleX = table ? LEFT + (CONTENT_WIDTH - bold.widthOfTextAtSize(title, titleSize)) / 2 : LEFT;
  page.drawText(title, { x: titleX, y, font: bold, size: titleSize });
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
      const rowWidth = row.atoms.reduce((sum, atom) => sum + atom.advance, 0);
      let x = x0 + row.indent + (row.centered ? Math.max(0, (row.width - rowWidth) / 2) : 0);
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
    if (cells.length === 1) { drawCell(cells[0].rows, cells[0].x, true); if (table) y -= ROW_GAP; continue; }
    const height = Math.max(...cells.map((cell) => cellHeight(cell.rows)));
    if (height > TOP - BOTTOM) throw new UnsupportedAgreementText('A row of the agreement is taller than one page.');
    if (y - height < BOTTOM) newPage();
    const top = y;
    for (const cell of cells) { y = top; drawCell(cell.rows, cell.x, false); }
    const rule = { thickness: 0.5, color: rgb(0.73, 0.73, 0.73) };
    // The signature area is one block, not a pair of language versions.
    const signatureArea = cells.some((cell) => cell.rows.some((row) => row.signatureRow));
    for (const cell of signatureArea ? [] : cells.slice(1)) {
      const x = cell.x - COLUMN_GAP / 2;
      page.drawLine({ start: { x, y: top + 8 }, end: { x, y: top - height + 8 }, ...rule });
    }
    y = top - height - ROW_GAP;
  }
  for (const placement of placements) {
    if (placement.rule) {
      placement.page.drawLine({ start: { x: placement.x, y: placement.y - 2 }, end: { x: placement.x + placement.rule, y: placement.y - 2 }, thickness: 0.7, color: rgb(0.4, 0.4, 0.4) });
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

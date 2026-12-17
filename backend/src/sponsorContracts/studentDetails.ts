import { PDFDocument, rgb, type PDFFont } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { liberationSerifRegular } from '../documents/fonts/liberationSerifRegular';
import { realDate } from '../sponsorCrm/model';
import { extractPdfAgreementBlocks, type AgreementBlock } from '../documents/pdfAgreementBlocks';

const labels = ['Full legal name', 'Address', 'Email', 'Course project', 'Selected option', 'Upfront tuition', 'Payment deadline', 'Existing company'];
export interface StudentFields {
  name: string; address: string; email: string; project: string; option: string; tuition: string; deadline: string; company: string;
}
const entries = (d: StudentFields) => [d.name, d.address, d.email, d.project, d.option, d.tuition, d.deadline, d.company];
const textOf = (b: AgreementBlock) => 'text' in b ? b.text : '';
const fieldHeader = /^Field\s*:?\s*Value(?:\s|$)/i;
const wrappedMavenLink = /\({1,2}(https:\/\/maven\.com\/[^()\s]+)\){1,2}/g;
export function studentTemplate(blocks: AgreementBlock[], offer = '') {
  const heading = blocks.findIndex(b => /^Student Details$/i.test(textOf(b)));
  const section = blocks.findIndex(b => /^3\.2\.\s+The three Options/i.test(textOf(b)));
  const end = blocks.findIndex(b => /^3\.3\.\s/.test(textOf(b)));
  if (heading < 0 || section < 0 || end <= section) return;
  const start = blocks.findIndex((b, i) => i > heading && fieldHeader.test(textOf(b)));
  const next = blocks.findIndex((b, i) => i > heading && /^1\. Parties/i.test(textOf(b)));
  if (start < 0 || next <= start) return;
  const blank = blocks.slice(start, next).map(textOf).join(' ');
  const part = blocks.slice(section + 1, end).map(textOf).join(' ');
  const options = [...part.matchAll(/Option (\d+):\s*(US\$[\d,]+):\s*([^:]+):\s*(.*?)(?= Option \d+:|$)/g)]
    .map(m => ['Option ' + m[1], m[2], m[3], m[4]]);
  const locked = offer.match(/\boption\s*([123])\b/i)?.[1];
  const choices = options.filter(row => !locked || row[0] === 'Option ' + locked);
  const supported = (blank.match(/_{3,}/g) || []).length === 8 && options.length === 3 && choices.length > 0;
  return { heading, next, section, end, options, choices, supported };
}

export function studentBlocks(blocks: AgreementBlock[], template: NonNullable<ReturnType<typeof studentTemplate>>, details?: StudentFields) {
  const result = [...blocks];
  const { heading, next, section, end, options } = template;
  result.splice(section + 1, end - section - 1, {
    type: 'table', headers: ['Option', 'Upfront tuition', 'Equity if a Qualifying Company is formed', 'Advisory and vesting if a Qualifying Company is formed'], rows: options,
  });
  const completedDetails: AgreementBlock[] = details
    ? [blocks[heading], { type: 'dl', rows: labels.map((label, i) => [label, entries(details)[i]]) }]
    : [];
  result.splice(heading, next - heading, ...completedDetails);
  return result.flatMap<AgreementBlock>(block => {
    if (block.type !== 'p') return [block];
    const text = block.text.replace(fieldHeader, '').replace(wrappedMavenLink, '$1').trim();
    // Blank rows in the physical signature schedule are handled by electronic signing.
    if (!text || /^(?:Full legal name|Selected Option|Date|Signature):\s*_{3,}$/i.test(text)) return [];
    return [{ ...block, text }];
  });
}

export function studentFields(input: unknown, email: string, choices: string[][]): StudentFields | undefined {
  const raw = input as Record<string, unknown> | null;
  const value = (key: string) => typeof raw?.[key] === 'string' ? raw[key].trim() : '';
  const row = choices.find(r => r[0] === value('option'));
  if (!row || value('email').toLowerCase() !== email.toLowerCase() || !realDate(value('deadline'))) return;
  const d = { name: value('name'), address: value('address'), email, project: value('project'),
    option: row[0], tuition: row[1], deadline: value('deadline'), company: value('company') };
  if (entries(d).some(v => !v || v.length > 160 || /[\x00-\x1f\x7f]/.test(v))) return;
  return d;
}

function fit(font: PDFFont, text: string, width: number, max: number) {
  const size = Math.min(max, width / font.widthOfTextAtSize(text, 1));
  if (size < 7.5) throw new Error('field-too-long');
  return size;
}

export async function filledStudentPdf(source: Buffer, d: StudentFields, rows: string[][]) {
  const pdf = await PDFDocument.load(source, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(Buffer.from(liberationSerifRegular, 'base64'), { subset: true });
  const chars = new Set(font.getCharacterSet());
  if ([...entries(d).join('')].some(c => !chars.has(c.codePointAt(0)!))) throw new Error('unsupported-character');
  // Locate the exact blank rows in the source, without assuming page numbers.
  await extractPdfAgreementBlocks(source, lines => {
    const heading = lines.findIndex(l => l.text === 'Student Details');
    const end = lines.findIndex(l => /^1\. Parties/.test(l.text));
    const blanks = lines.slice(heading + 1, end).filter(l => /_{3,}/.test(l.text));
    if (heading < 0 || end < 0 || blanks.length !== 8) throw new Error('unsupported-layout');
    for (const line of lines) {
      const maven = line.text.replace(wrappedMavenLink, '$1');
      if (!/^Field\s*:?\s*Value$/i.test(line.text) && maven === line.text) continue;
      const page = pdf.getPage(line.page - 1);
      const width = line.endX - line.x;
      page.drawRectangle({
        x: line.x - 1, y: line.y - 3, width: width + 2, height: line.size + 5, color: rgb(1, 1, 1),
      });
      if (maven !== line.text) page.drawText(maven, {
        x: line.x, y: line.y, font, size: fit(font, maven, width, line.size),
      });
    }
    const fields = blanks.map((line, i) => ({ line, value: entries(d)[i] }));
    const student = lines.map(l => l.text).lastIndexOf('Student');
    if (student > end) {
      for (const line of lines.slice(student + 1, student + 6)) {
        if (!/_{3,}$/.test(line.text)) continue;
        if (/^Full legal name:/.test(line.text)) fields.push({ line, value: d.name });
        if (/^Selected Option:/.test(line.text)) fields.push({ line, value: d.option });
        if (/^(Date|Signature):/.test(line.text)) fields.push({ line, value: 'See electronic signature certificate' });
      }
    }
    for (const { line, value } of fields) {
      const page = pdf.getPage(line.page - 1);
      const x = line.endX - (line.text.match(/_+$/)?.[0].length || 0) * line.size * 0.556;
      const left = Math.max(line.x, x);
      const size = fit(font, value, page.getWidth() - left - 38, 11);
      page.drawRectangle({ x: left - 1, y: line.y - 3, width: line.endX - left + 3, height: 6, color: rgb(1, 1, 1) });
      page.drawText(value, { x: left, y: line.y, size, font });
    }
    const header = lines.findIndex(l => /^3\.2\. The three Options/i.test(l.text));
    const after = lines.findIndex(l => /^3\.3\. /.test(l.text));
    const top = lines[header + 1], bottom = lines[after - 1];
    if (header < 0 || after <= header || top.page !== bottom.page || top.y - bottom.y < 85) throw new Error('unsupported-layout');
    const page = pdf.getPage(top.page - 1);
    const height = top.y - bottom.y + 16, width = page.getWidth() - top.x * 2;
    page.drawRectangle({ x: top.x - 1, y: bottom.y - 4, width: width + 3, height, color: rgb(1, 1, 1) });
    const text = (value: string, x: number, y: number, space: number, size = 10) =>
      page.drawText(value, { x, y, font, size: fit(font, value, space, size) });
    text('Equity and advisory terms apply only if a Qualifying Company is formed.', top.x, top.y + 1, width);
    const rowHeight = (height - 15) / rows.length;
    rows.forEach(([option, tuition, equity, advisory], i) => {
      const y = top.y - 14 - i * rowHeight;
      page.drawRectangle({ x: top.x, y: y - rowHeight + 10, width, height: rowHeight - 1, color: rgb(0.94, 0.96, 0.98) });
      text(option, top.x + 5, y, 65);
      text(tuition, top.x + 5, y - 11, 65);
      const content = 'Equity: ' + equity + '. Advisory and vesting: ' + advisory;
      let part = '', offset = 0;
      for (const word of content.split(' ')) {
        const candidate = (part + ' ' + word).trim();
        if (font.widthOfTextAtSize(candidate, 9) > width - 82) {
          text(part, top.x + 75, y - offset, width - 82, 9);
          offset += 10;
          part = word;
        } else part = candidate;
      }
      if (offset > rowHeight - 8) throw new Error('unsupported-layout');
      text(part, top.x + 75, y - offset, width - 82, 9);
    });
  });
  return Buffer.from(await pdf.save());
}

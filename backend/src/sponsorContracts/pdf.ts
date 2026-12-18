import { drawInk } from './phoneSignature';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createHash } from 'crypto';
import fontkit from '@pdf-lib/fontkit';
import { liberationSerifRegular } from '../documents/fonts/liberationSerifRegular';
import { liberationSerifBold } from '../documents/fonts/liberationSerifBold';
import { vatRuleFor, type ContractSigner, type ContractTerms } from './types';

export interface AuditEvent {
  action: string;
  at: string;
  role?: string;
  detail?: string;
  ip?: string;
  userAgent?: string;
}

export interface RenderContext {
  contractId: string;
  signers: ContractSigner[];
  auditEvents?: AuditEvent[];
}

/** The standard PDF fonts cover latin-1 plus a few typographic characters;
 * anything outside that range would render as noise. */
function text(value: unknown, max: number): string {
  const clean = String(value ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? clean.slice(0, max) : clean;
}

function money(value: number, currency: string): string {
  return value.toFixed(2) + ' ' + currency;
}

function wrap(draw: (row: string) => void, value: string, face: any, size: number, maxWidth: number): void {
  if (!value) { draw(''); return; }
  let row = '';
  for (const token of value.split(/(\s+)/)) {
    if (!token) continue;
    if (!row && /^\s+$/.test(token)) continue;
    if (face.widthOfTextAtSize(row + token, size) <= maxWidth) {
      row += token;
      continue;
    }
    if (row.trim()) {
      draw(row.trimEnd());
      row = '';
      if (/^\s+$/.test(token)) continue;
    }
    if (face.widthOfTextAtSize(token, size) <= maxWidth) {
      row = token;
      continue;
    }
    for (const char of token) {
      if (face.widthOfTextAtSize(row + char, size) > maxWidth) { draw(row); row = ''; }
      row += char;
    }
  }
  if (row) draw(row.trimEnd());
}

/** Renders the sponsor contract. Without signedAt dates the signature blocks
 * render as blank signing lines (draft/send state). With signatures filled
 * and an audit trail the same layout becomes the final signed PDF; pdf-lib
 * output has no form fields, so the result is flat by construction. */
export async function renderContractPdf(terms: ContractTerms, context: RenderContext): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = pdf.embedStandardFont(StandardFonts.Helvetica);
  const bold = pdf.embedStandardFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([595.28, 841.89]);
  let y = 790;
  pdf.setTitle('Sponsorship Agreement ' + context.contractId);
  pdf.setSubject('DataTalks.Club sponsorship agreement (electronic signature)');
  function ensureSpace(height: number): void {
    if (y - height < 60) { page = pdf.addPage([595.28, 841.89]); y = 790; }
  }
  function line(value: string, heading = false): void {
    const face = heading ? bold : font, size = heading ? 13 : 10.5;
    for (const paragraph of text(value, 4000).split(String.fromCharCode(10))) {
      ensureSpace(17);
      wrap((row) => { ensureSpace(17); page.drawText(row, { x: 50, y, font: face, size }); y -= 16; }, paragraph, face, size, 495);
    }
    y -= 4;
  }
  const vat = vatRuleFor(terms.payerCountry);
  line('SPONSORSHIP AGREEMENT', true);
  line('Contract: ' + context.contractId);
  line('Parties', true);
  line('Provider: DataTalks.Club (DataTalks UG, Hamburg, Germany)');
  line('Sponsor: ' + terms.company);
  line('Legal payer: ' + terms.legalPayer + ' (' + terms.payerCountry + ')');
  line('Scope', true);
  line(terms.scope);
  line('Dates', true);
  line('Contract period: ' + terms.startDate + ' to ' + terms.endDate);
  line('The first deliverable starts at least one month after signing.');
  line('Fee and VAT', true);
  line('Agreed fee: ' + money(terms.priceEur, terms.currency));
  if (vat.apply) {
    line('VAT: German VAT of ' + vat.rate + ' percent applies on top of the fee.');
  } else if (vat.reverseCharge) {
    line('VAT: Reverse charge applies (EU B2B). The legal payer accounts for VAT in its member state.');
  } else {
    line('VAT: Not applicable (customer outside the EU).');
  }
  line('Cancellation', true);
  line('After signing, cancelling the sponsorship incurs a cancellation fee of 50 percent of the agreed fee.');
  line('Electronic signature', true);
  line('The parties sign this agreement electronically. Under EU regulation 910/2014 (eIDAS) this');
  line('constitutes a Simple Electronic Signature (SES). Each signature event (time, IP address,');
  line('browser) is recorded on the audit page of the signed document.');
  line('Signatures', true);
  for (const signer of context.signers) {
    ensureSpace(110);
    const label = signer.role === 'counter' ? 'For DataTalks.Club' : 'For the sponsor';
    line(label + ': ' + signer.name + ' (' + signer.email + ')');
    if (signer.signedAt) {
      if (signer.ink) { drawInk(page, signer.ink, 50, y); y -= 56; }
      line('Signed electronically at ' + signer.signedAt + (signer.ip ? ' from IP ' + signer.ip : ''));
    } else {
      line('Signature: ____________________________');
    }
  }
  const events = context.auditEvents || [];
  if (events.length > 0) {
    page = pdf.addPage([595.28, 841.89]);
    y = 790;
    line('AUDIT TRAIL', true);
    line('Contract ' + context.contractId + ' - electronic signing events (UTC):');
    for (const event of events) {
      line('- ' + event.at + '  ' + event.action + (event.role ? ' (' + event.role + ')' : '') + (event.detail ? ' - ' + event.detail : ''));
      if (event.ip) line('  IP: ' + event.ip + (event.userAgent ? '  User-Agent: ' + text(event.userAgent, 200) : ''));
    }
    line('This page is part of the signed document. The document SHA-256 hash is stored with the');
    line('contract record; a stored hash mismatch means the document was altered after signing.');
  }
  const bytes = await pdf.save();
  return bytes;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

export interface SignedDocumentContext {
  contractId: string;
  title: string;
  sourceSha256: string;
  alreadySignedBy: string[];
  signers: ContractSigner[];
  auditEvents: AuditEvent[];
}

/** Appends the signing certificate page(s) to an uploaded PDF. The original
 * pages are copied untouched (so the signature DataTalks.Club already placed
 * in the PDF is kept); the certificate lists the original's SHA-256, who had
 * already signed, the external signer's electronic signature and the audit
 * trail. */
export async function renderSignedDocumentPdf(source: Uint8Array, context: SignedDocumentContext): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(source, { updateMetadata: false });
  const font = pdf.embedStandardFont(StandardFonts.Helvetica);
  const bold = pdf.embedStandardFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([595.28, 841.89]);
  let y = 790;
  function line(value: string, heading = false): void {
    const face = heading ? bold : font, size = heading ? 13 : 10;
    for (const paragraph of text(value, 4000).split(String.fromCharCode(10))) {
      wrap((row) => {
        if (y < 60) { page = pdf.addPage([595.28, 841.89]); y = 790; }
        page.drawText(row, { x: 50, y, font: face, size });
        y -= 15;
      }, paragraph, face, size, 495);
    }
    y -= 3;
  }
  line('Electronic signing record', true);
  line('Document: ' + context.title);
  line('Signing request ID: ' + context.contractId);
  line('SHA-256 of the reviewed agreement: ' + context.sourceSha256);
  if (context.alreadySignedBy.length) {
    line('Prior signatures on the source PDF', true);
    for (const name of context.alreadySignedBy) line(name);
  }
  line('Signers', true);
  line('Signed under EU regulation 910/2014 (eIDAS) as a Simple Electronic Signature (SES).');
  for (const signer of context.signers) {
    line(signer.name + ' (' + signer.email + ')');
    if (signer.ink) {
      if (y < 120) { page = pdf.addPage([595.28, 841.89]); y = 790; }
      drawInk(page, signer.ink, 50, y);
      y -= 56;
    }
    line(signer.signedAt ? 'Signed electronically at ' + signer.signedAt + (signer.ip ? ' from IP ' + signer.ip : '') : 'Not signed');
  }
  line('Signing history (UTC)', true);
  for (const event of context.auditEvents) {
    line('- ' + event.at + '  ' + event.action + (event.role ? ' (' + event.role + ')' : '') + (event.detail ? ' - ' + event.detail : ''));
    if (event.ip) line('  IP: ' + event.ip + (event.userAgent ? '  User-Agent: ' + text(event.userAgent, 200) : ''));
  }
  line('The SHA-256 of this complete file is stored with the signing request; a mismatch means the file was altered after signing.');
  return await pdf.save();
}

/** Standard PDF fonts only draw WinAnsi text: map typographic characters and drop the rest. */
function winAnsi(value: string): string {
  return value
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/…/g, '...').replace(/ /g, ' ').replace(/•/g, '-')
    .replace(/[^\x09\x0a\x20-\x7e\xa1-\xff]/g, '?');
}

/** Renders plain agreement text (headings are lines that start a numbered section) as a flat A4 PDF. */
export class UnsupportedAgreementText extends Error {}

export async function renderTextPdf(title: string, body: string, format: 'sow' | 'agreement' = 'sow'): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const agreement = format === 'agreement';
  if (agreement) pdf.registerFontkit(fontkit);
  const font = agreement
    ? await pdf.embedFont(Buffer.from(liberationSerifRegular, 'base64'), { subset: true })
    : pdf.embedStandardFont(StandardFonts.Helvetica);
  const bold = agreement
    ? await pdf.embedFont(Buffer.from(liberationSerifBold, 'base64'), { subset: true })
    : pdf.embedStandardFont(StandardFonts.HelveticaBold);
  if (agreement) {
    const regular = new Set(font.getCharacterSet());
    const headings = new Set(bold.getCharacterSet());
    if ([...title + body.replaceAll('\n', '')].some(char => !regular.has(char.codePointAt(0)!) || !headings.has(char.codePointAt(0)!))) {
      throw new UnsupportedAgreementText('The agreement uses characters the PDF font cannot render.');
    }
  } else {
    title = winAnsi(title);
    body = winAnsi(body);
  }
  let page = pdf.addPage([595.28, 841.89]);
  let y = 790;
  pdf.setTitle(title);
  pdf.setSubject(agreement ? 'Electronic signing agreement' : 'DataTalks.Club statement of work (electronic signature)');
  const ensureSpace = (height: number) => {
    if (y - height < 60) { page = pdf.addPage([595.28, 841.89]); y = 790; }
  };
  const write = (value: string, face: typeof font, size: number, indent = 0) => {
    wrap((row) => { ensureSpace(size + 5); page.drawText(row, { x: 50 + indent, y, font: face, size }); y -= size + 4; }, value, face, size, 495 - indent);
  };
  write(title, bold, 14);
  y -= 6;
  for (const raw of body.split('\n')) {
    const lineText = raw.trimEnd();
    if (!lineText.trim()) { y -= 6; continue; }
    const heading = /^\d+\.\s+\S/.test(lineText) && lineText.length < 70;
    if (heading) ensureSpace(40);
    const bullet = /^\s*-\s+/.test(lineText);
    write(lineText.trim(), heading ? bold : font, heading ? 11.5 : 10.5, bullet ? 12 : 0);
  }
  return pdf.save();
}

import QRCode from 'qrcode';
import type { PDFPage } from 'pdf-lib';
import { contractTokenHash, newSigningToken } from '../db/sponsorContracts';

export type Ink = [number, number][][];
export interface PhoneTransfer {
  hash: string;
  expires: number;
  credential: string;
  documentHash: string;
  ink?: Ink;
}

export function validInk(input: unknown): input is Ink {
  if (!Array.isArray(input) || !input.length || input.length > 64) return false;
  let points = 0;
  let length = 0;
  for (const stroke of input) {
    if (!Array.isArray(stroke) || !stroke.length || (points += stroke.length) > 1600) return false;
    for (const [i, point] of stroke.entries()) {
      if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isInteger)
        || point[0] < 0 || point[0] > 600 || point[1] < 0 || point[1] > 200) return false;
      if (i) length += Math.hypot(point[0] - stroke[i - 1][0], point[1] - stroke[i - 1][1]);
    }
  }
  return length > 15;
}

export function drawInk(page: PDFPage, ink: Ink, x: number, y: number, scale = 1 / 4) {
  const position = ([a, b]: [number, number]) => ({ x: x + a * scale, y: y - b * scale });
  for (const stroke of ink) for (let i = 1; i < stroke.length; i++) {
    page.drawLine({ start: position(stroke[i - 1]), end: position(stroke[i]), thickness: 0.9 });
  }
}

export async function makeTransfer(base: string, credential: string, documentHash: string, now: number) {
  const token = newSigningToken();
  const url = base + '#signature=' + token;
  const transfer: PhoneTransfer = { hash: contractTokenHash(token), credential, documentHash, expires: now + 600000 };
  return { transfer, url, qr: await QRCode.toDataURL(url, { width: 280, margin: 4, errorCorrectionLevel: 'M' }) };
}

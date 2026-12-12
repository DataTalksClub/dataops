import { dirname, join } from 'node:path';

/** Widest rendered page in CSS-pixel terms times a 2x phone density. */
const TARGET_WIDTH_PX = 1240;

/**
 * Render one page of a PDF to PNG with the backend's own pdfjs-dist and
 * @napi-rs/canvas (the same runtime invoice extraction uses). The signing page
 * shows these images in its scrollable document frame on browsers without a
 * built-in PDF viewer (most phones), so every signer reads the agreement on
 * the page without a client-side PDF library. Only the requested page is
 * rendered, so a long document costs no more per request than a short one;
 * the size cap and per-page dimension cap bound the work.
 */
export async function renderPdfPagePng(bytes: Uint8Array, pageNumber: number): Promise<{ png: Buffer; pages: number } | null> {
  if (bytes.length > 25 * 1024 * 1024 || Buffer.from(bytes.subarray(0, 5)).toString() !== '%PDF-') throw new Error('invalid-pdf');
  // Keep native ESM import through the CommonJS build.
  const load = new Function('return import("pdfjs-dist/legacy/build/pdf.mjs")') as () => Promise<typeof import('pdfjs-dist')>;
  const pdfjs = await load();
  const { createCanvas } = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false, verbosity: 0,
    standardFontDataUrl: join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/' });
  try {
    const doc = await task.promise;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > doc.numPages) return null;
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(4, TARGET_WIDTH_PX / base.width);
    const viewport = page.getViewport({ scale });
    if (!Number.isFinite(viewport.width * viewport.height) || viewport.width > 5000 || viewport.height > 8000) throw new Error('pdf-page-dimension-limit');
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    try {
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
      return { png: canvas.toBuffer('image/png'), pages: doc.numPages };
    } finally { canvas.width = 1; canvas.height = 1; page.cleanup(); }
  } finally { await task.destroy(); }
}

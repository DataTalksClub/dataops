/**
 * The signing page renders the PDF in the page with PDF.js on browsers that
 * have no built-in PDF viewer (most phones). It loads the same pdfjs-dist
 * build the backend already ships for invoice extraction (the SAM artifact
 * keeps exactly these two files), so the browser and the Lambda never drift.
 */
export const PDF_VIEWER_ASSETS: Readonly<Record<string, string>> = Object.freeze({
  '/esign-viewer/pdf.mjs': 'pdf.mjs',
  '/esign-viewer/pdf.worker.mjs': 'pdf.worker.mjs',
});

export function isPdfViewerAsset(path: string): boolean {
  return Object.prototype.hasOwnProperty.call(PDF_VIEWER_ASSETS, path);
}

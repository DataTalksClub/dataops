import { dirname, join } from 'node:path';

export type AgreementBlock =
  | { type: 'h3'; text: string }
  | { type: 'h4'; text: string }
  | { type: 'p'; text: string }
  | { type: 'blockquote'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'dl'; rows: [string, string][] }
  | { type: 'table'; headers: string[]; rows: string[][] };

interface TextRun {
  str: string;
  x: number;
  y: number;
  width: number;
  size: number;
  font: string;
}

interface LineSegment {
  x: number;
  endX: number;
  text: string;
}

interface VisualLine {
  page: number;
  y: number;
  x: number;
  endX: number;
  size: number;
  font: string;
  distinctFont: boolean;
  cells: string[];
  segments: LineSegment[];
  text: string;
}

const CERTIFICATE_HEADINGS = new Set([
  'ELECTRONIC SIGNATURE CERTIFICATE',
  'AUDIT TRAIL',
]);

const GENERIC_PAIR_HEADERS = new Set([
  'field|value',
  'term|details',
  'term|value',
  'item|details',
  'item|value',
]);

function cleanRunText(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\u00ad/g, '');
}

function isPageNumberFooter(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:page\s+)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})$/i.test(trimmed)
    || /^page\s+\d{1,4}$/i.test(trimmed)
    || /^[-–]\s*\d{1,4}\s*[-–]$/.test(trimmed);
}

function buildVisualLines(runs: TextRun[], page: number): VisualLine[] {
  if (!runs.length) return [];
  const sorted = [...runs].sort((a, b) => (Math.abs(b.y - a.y) > 1.5 ? b.y - a.y : a.x - b.x));
  const groups: TextRun[][] = [];
  for (const run of sorted) {
    const lastGroup = groups.at(-1);
    if (!lastGroup) {
      groups.push([run]);
      continue;
    }
    const anchor = lastGroup[0];
    const tol = Math.max(2.5, Math.min(run.size, anchor.size) * 0.38);
    if (Math.abs(run.y - anchor.y) <= tol) {
      lastGroup.push(run);
    } else {
      groups.push([run]);
    }
  }

  // Tally dominant font on this page so bold-only headings at body size stand out.
  const fontChars = new Map<string, number>();
  let totalPageChars = 0;
  for (const run of runs) {
    const count = run.str.trim().length;
    if (!count) continue;
    fontChars.set(run.font, (fontChars.get(run.font) || 0) + count);
    totalPageChars += count;
  }
  let pageBodyFont = '';
  let pageBodyFontCount = 0;
  for (const [font, count] of fontChars) {
    if (count > pageBodyFontCount) {
      pageBodyFont = font;
      pageBodyFontCount = count;
    }
  }
  const hasMultipleFonts = fontChars.size > 1 && totalPageChars > 0 && pageBodyFontCount / totalPageChars >= 0.55;

  const lines: VisualLine[] = [];
  for (const group of groups) {
    group.sort((a, b) => a.x - b.x);
    const cells: string[] = [];
    const segments: LineSegment[] = [];
    let current = '';
    let segText = '';
    let segStart = group[0].x;
    let prevEnd = group[0].x;
    let prevSize = group[0].size;
    const sizeWeights = new Map<number, number>();
    const fontWeights = new Map<string, number>();

    for (let index = 0; index < group.length; index += 1) {
      const run = group[index];
      const weight = run.str.trim().length;
      if (weight > 0) {
        const bucket = Math.round(run.size * 2) / 2;
        sizeWeights.set(bucket, (sizeWeights.get(bucket) || 0) + weight);
        fontWeights.set(run.font, (fontWeights.get(run.font) || 0) + weight);
      }
      if (index === 0) {
        current = run.str;
        segText = run.str;
        segStart = run.x;
        prevEnd = run.x + run.width;
        prevSize = run.size;
        continue;
      }
      const gap = run.x - prevEnd;
      const refSize = Math.max(prevSize, run.size, 8);
      if (gap > refSize * 0.68) {
        const segTrimmed = segText.replace(/\s+/g, ' ').trim();
        if (segTrimmed) segments.push({ x: segStart, endX: prevEnd, text: segTrimmed });
        segText = run.str;
        segStart = run.x;
      } else if (gap > refSize * 0.12 && !segText.endsWith(' ') && !run.str.startsWith(' ')) {
        segText += ' ' + run.str;
      } else {
        segText += run.str;
      }
      if (gap > refSize * 2.4) {
        const trimmed = current.replace(/\s+/g, ' ').trim();
        if (trimmed) cells.push(trimmed);
        current = run.str;
      } else if (gap > refSize * 0.12 && !current.endsWith(' ') && !run.str.startsWith(' ')) {
        current += ' ' + run.str;
      } else {
        current += run.str;
      }
      prevEnd = Math.max(prevEnd, run.x + run.width);
      prevSize = run.size;
    }
    const lastSeg = segText.replace(/\s+/g, ' ').trim();
    if (lastSeg) segments.push({ x: segStart, endX: prevEnd, text: lastSeg });
    const lastCell = current.replace(/\s+/g, ' ').trim();
    if (lastCell) cells.push(lastCell);
    if (!cells.length) continue;

    let lineSize = group[0].size;
    let bestSizeWeight = -1;
    for (const [bucket, weight] of sizeWeights) {
      if (weight > bestSizeWeight) {
        lineSize = bucket;
        bestSizeWeight = weight;
      }
    }
    let lineFont = group[0].font;
    let bestFontWeight = -1;
    for (const [font, weight] of fontWeights) {
      if (weight > bestFontWeight) {
        lineFont = font;
        bestFontWeight = weight;
      }
    }

    const text = cells.length === 1
      ? cells[0]
      : cells.length === 2 && cells[0].endsWith(':')
        ? cells[0] + ' ' + cells[1]
        : cells.join(' · ');

    lines.push({
      page,
      y: group[0].y,
      x: group[0].x,
      endX: prevEnd,
      size: lineSize,
      font: lineFont,
      distinctFont: hasMultipleFonts && lineFont !== pageBodyFont,
      cells: cells.length === 2 && cells[0].endsWith(':') ? [text] : cells,
      segments,
      text,
    });
  }
  return lines;
}

const BULLET_RE = /^(?:[-•*‣▪]\s+|–\s+)(.+)$/;
const ORDERED_RE = /^(\d{1,2})[.)]\s+(.+)$/;
const SUBCLAUSE_RE = /^\d+\.\d+(?:\.\d+)*\.?\s+/;
const BLOCKQUOTE_RE = /^>\s*(.+)$/;
const LABEL_START_RE = /^[A-Z][A-Za-z0-9 /()-]{1,28}:\s+\S/;
const WRAPPED_URL_END_RE = /https?:\/\/\S*[/_=&?-]$/i;

function joinWrappedText(acc: string, nextLine: string): string {
  const trimmed = nextLine.trim();
  if (!trimmed) return acc;
  if (WRAPPED_URL_END_RE.test(acc) && /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/.test(trimmed)) {
    return acc + trimmed;
  }
  return acc + ' ' + trimmed;
}

/**
 * Extract semantic reading blocks (headings, paragraphs, lists, definition
 * pairs and tables) from the exact PDF bytes of an agreement. Used by the
 * public signing endpoint so signers read clean, responsive HTML text on any
 * phone width while signing the unchanged underlying PDF.
 */
export async function extractPdfAgreementBlocks(bytes: Uint8Array, inspect?: (lines: VisualLine[]) => void): Promise<AgreementBlock[]> {
  if (bytes.length > 25 * 1024 * 1024 || Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') {
    throw new Error('invalid-pdf');
  }
  const load = new Function('return import("pdfjs-dist/legacy/build/pdf.mjs")') as () => Promise<typeof import('pdfjs-dist')>;
  const pdfjs = await load();
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
    standardFontDataUrl: join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/',
  });

  try {
    const doc = await task.promise;
    const allLines: VisualLine[] = [];

    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const runs: TextRun[] = [];
        for (const item of content.items) {
          if (!('str' in item)) continue;
          const str = cleanRunText(item.str);
          if (!str.trim()) continue;
          const size = Math.round((Math.hypot(item.transform[2], item.transform[3]) || item.height || Math.abs(item.transform[0]) || 10) * 10) / 10;
          runs.push({
            str,
            x: item.transform[4],
            y: item.transform[5],
            width: Math.max(0, item.width || 0),
            size,
            font: item.fontName || '',
          });
        }
        const pageLines = buildVisualLines(runs, pageNumber);
        if (!pageLines.length) continue;
        if (pageNumber > 1 && CERTIFICATE_HEADINGS.has(pageLines[0].text.trim().toUpperCase())) {
          break;
        }
        if (doc.numPages > 1 && pageLines.length > 1 && isPageNumberFooter(pageLines[0].text)) {
          pageLines.shift();
        }
        if (doc.numPages > 1 && pageLines.length > 1 && isPageNumberFooter(pageLines[pageLines.length - 1].text)) {
          pageLines.pop();
        }
        allLines.push(...pageLines);
      } finally {
        page.cleanup();
      }
    }

    inspect?.(allLines);
    if (!allLines.length) return [];

    // Baseline body font size = size bucket with most characters across the agreement.
    const sizeChars = new Map<number, number>();
    let minX = Infinity;
    let maxEndX = 0;
    for (const line of allLines) {
      sizeChars.set(line.size, (sizeChars.get(line.size) || 0) + line.text.length);
      if (line.x < minX) minX = line.x;
      if (line.endX > maxEndX) maxEndX = line.endX;
    }
    let bodySize = allLines[0].size;
    let bestChars = -1;
    for (const [size, count] of sizeChars) {
      if (count > bestChars) {
        bodySize = size;
        bestChars = count;
      }
    }
    const columnWidth = Math.max(200, maxEndX - minX);
    const hasMajorHeadings = allLines.some((line) => line.size >= bodySize + 1.8 && line.text.length <= 160);

    const headingKind = (line: VisualLine, prev: VisualLine | null, next: VisualLine | null): 'h3' | 'h4' | null => {
      if (line.cells.length > 1) return null;
      const text = line.text.trim();
      if (!text || text.length > 160 || BULLET_RE.test(text) || BLOCKQUOTE_RE.test(text) || SUBCLAUSE_RE.test(text)) {
        return null;
      }
      if (line.size >= bodySize + 1.8) return 'h3';
      if (line.size >= bodySize + 0.7) return hasMajorHeadings ? 'h4' : 'h3';

      const gapBefore = !prev || prev.page !== line.page ? Infinity : prev.y - line.y;
      const gapAfter = !next || next.page !== line.page ? Infinity : line.y - next.y;
      const isolated = gapBefore > bodySize * 1.65 && (gapAfter > bodySize * 1.35 || !next);

      if (line.distinctFont && isolated && text.length <= 110 && !/[.,;]$/.test(text)) {
        return hasMajorHeadings ? 'h4' : 'h3';
      }
      if (isolated && allLines.length > 2 && text.length >= 3 && text.length <= 80 && /[A-Z]/.test(text) && text === text.toUpperCase() && !/[.,;]$/.test(text)) {
        return 'h3';
      }
      if (isolated && /^(?:section\s+)?\d{1,2}\.\s+[A-Z][A-Za-z0-9 ,()&/-]{2,70}$/.test(text) && !text.includes(':')) {
        return hasMajorHeadings ? 'h4' : 'h3';
      }
      return null;
    };

    const isWrappedContinuation = (prev: VisualLine, next: VisualLine): boolean => {
      const prevWidth = prev.endX - prev.x;
      if (next.text.startsWith('Signature:')) return false;
      if (LABEL_START_RE.test(next.text) && prevWidth < columnWidth * 0.78) return false;
      if (prev.page !== next.page) {
        return !/[.!?:;]$/.test(prev.text) && prevWidth >= columnWidth * 0.70;
      }
      const yGap = prev.y - next.y;
      if (yGap <= 0) return false;
      if (yGap <= bodySize * 1.72) {
        if (/[.!?]$/.test(prev.text) && prevWidth < columnWidth * 0.65) return false;
        return true;
      }
      // Slightly wider paragraph line-height where a sentence clearly continues in lowercase.
      return yGap <= bodySize * 2.1 && !/[.!?:;]$/.test(prev.text) && /^[a-z(]/.test(next.text);
    };

    const blocks: AgreementBlock[] = [];
    let seenH3 = false;
    let index = 0;

    while (index < allLines.length) {
      const line = allLines[index];
      const prev = index > 0 ? allLines[index - 1] : null;
      const next = index + 1 < allLines.length ? allLines[index + 1] : null;

      // 1. Multi-column table or definition rows (aligned column X anchors or wide multi-cell rows).
      if (line.segments.length >= 2 && !(line.segments.length === 2 && line.segments[0].text.endsWith(':'))) {
        const colXs = line.segments.map((seg) => seg.x);
        const tol = Math.max(8, bodySize * 1.1);
        const matchColumns = (cand: VisualLine): string[] | null => {
          if (!cand.segments.length) return null;
          if (cand.segments.length === 1 && cand.segments[0].x <= colXs[0] + tol && cand.segments[0].endX > colXs[1] + tol) {
            return null;
          }
          const row = Array.from({ length: colXs.length }, () => '');
          for (const seg of cand.segments) {
            let bestCol = -1;
            let bestDist = Infinity;
            for (let col = 0; col < colXs.length; col += 1) {
              const dist = Math.abs(seg.x - colXs[col]);
              if (dist <= tol && dist < bestDist) {
                bestDist = dist;
                bestCol = col;
              }
            }
            if (bestCol < 0) return null;
            if (bestCol + 1 < colXs.length && seg.endX > colXs[bestCol + 1] + tol * 0.6) return null;
            row[bestCol] = row[bestCol] ? row[bestCol] + ' ' + seg.text : seg.text;
          }
          return row;
        };

        const parsedRows: string[][] = [line.segments.map((seg) => seg.text)];
        let multiColRowCount = 1;
        let scan = index + 1;
        let prevTableLine = line;
        while (scan < allLines.length) {
          const cand = allLines[scan];
          const samePage = cand.page === prevTableLine.page;
          const nextPage = cand.page === prevTableLine.page + 1;
          if (!samePage && !nextPage) break;
          if (samePage && prevTableLine.y - cand.y > bodySize * 2.6) break;
          const mapped = matchColumns(cand);
          if (!mapped) break;
          const populated = mapped.filter(Boolean).length;
          if (nextPage && populated < 2 && !mapped[0]) break;
          if (populated >= 2) multiColRowCount += 1;
          const isContinuation = samePage
            && prevTableLine.y - cand.y <= bodySize * 1.85
            && (!mapped[0] || /^[a-z(]/.test(mapped[0]));
          if (isContinuation) {
            const target = parsedRows[parsedRows.length - 1];
            for (let col = 0; col < colXs.length; col += 1) {
              if (mapped[col]) target[col] = target[col] ? target[col] + ' ' + mapped[col] : mapped[col];
            }
          } else {
            // Skip repeated table header at the top of the next page.
            const isRepeatedHeader = nextPage
              && parsedRows.length >= 2
              && mapped.every((cell, col) => cell.toLowerCase() === parsedRows[0][col].toLowerCase());
            if (!isRepeatedHeader) parsedRows.push(mapped);
          }
          prevTableLine = cand;
          scan += 1;
        }

        if (parsedRows.length >= 2 && multiColRowCount >= 2) {
          index = scan;
          if (colXs.length === 2) {
            const firstKey = (parsedRows[0][0] + '|' + parsedRows[0][1]).toLowerCase();
            const start = GENERIC_PAIR_HEADERS.has(firstKey) ? 1 : 0;
            const rows: [string, string][] = parsedRows.slice(start)
              .filter((row) => row[0] || row[1])
              .map((row) => [row[0] || '', row[1] || '']);
            if (rows.length) blocks.push({ type: 'dl', rows });
          } else {
            blocks.push({ type: 'table', headers: parsedRows[0], rows: parsedRows.slice(1) });
          }
          continue;
        }

        // Fallback: wide-gap multi-cell rows whose X positions vary across rows.
        if (line.cells.length >= 2 && next && next.cells.length >= 2 && next.page === line.page) {
          const tableLines: VisualLine[] = [line];
          index += 1;
          while (index < allLines.length && allLines[index].cells.length >= 2 && allLines[index].page === line.page) {
            tableLines.push(allLines[index]);
            index += 1;
          }
          const maxCols = Math.max(...tableLines.map((row) => row.cells.length));
          if (maxCols === 2) {
            const firstKey = (tableLines[0].cells[0] + '|' + tableLines[0].cells[1]).toLowerCase();
            const start = GENERIC_PAIR_HEADERS.has(firstKey) ? 1 : 0;
            const rows: [string, string][] = tableLines.slice(start).map((row) => [row.cells[0] || '', row.cells[1] || '']);
            if (rows.length) blocks.push({ type: 'dl', rows });
          } else {
            const headers = Array.from({ length: maxCols }, (_, col) => tableLines[0].cells[col] || '');
            const rows = tableLines.slice(1).map((row) => Array.from({ length: maxCols }, (_, col) => row.cells[col] || ''));
            blocks.push({ type: 'table', headers, rows });
          }
          continue;
        }
      }

      // 2. Headings (keeping h3 before h4 so heading hierarchy never skips a level).
      const rawHeading = headingKind(line, prev, next);
      if (rawHeading) {
        const type: 'h3' | 'h4' = rawHeading === 'h4' && !seenH3 ? 'h3' : rawHeading;
        if (type === 'h3') seenH3 = true;
        let headingText = line.text.trim();
        let lastLine = line;
        index += 1;
        while (index < allLines.length) {
          const candidate = allLines[index];
          if (candidate.page !== lastLine.page) break;
          if (candidate.size !== lastLine.size || candidate.font !== lastLine.font) break;
          if (lastLine.y - candidate.y > lastLine.size * 1.65) break;
          if (headingKind(candidate, lastLine, allLines[index + 1] || null) !== rawHeading) break;
          headingText += ' ' + candidate.text.trim();
          lastLine = candidate;
          index += 1;
        }
        blocks.push({ type, text: headingText });
        continue;
      }

      // 3. Blockquotes (> ...).
      const quoteMatch = line.text.match(BLOCKQUOTE_RE);
      if (quoteMatch) {
        let quoteText = quoteMatch[1].trim();
        let lastLine = line;
        index += 1;
        while (index < allLines.length) {
          const candidate = allLines[index];
          const nextQuote = candidate.text.match(BLOCKQUOTE_RE);
          if (nextQuote) {
            quoteText += ' ' + nextQuote[1].trim();
            lastLine = candidate;
            index += 1;
            continue;
          }
          if (
            candidate.cells.length === 1
            && !headingKind(candidate, lastLine, allLines[index + 1] || null)
            && !BULLET_RE.test(candidate.text)
            && !SUBCLAUSE_RE.test(candidate.text)
            && isWrappedContinuation(lastLine, candidate)
          ) {
            quoteText = joinWrappedText(quoteText, candidate.text);
            lastLine = candidate;
            index += 1;
            continue;
          }
          break;
        }
        blocks.push({ type: 'blockquote', text: quoteText });
        continue;
      }

      // 4. Unordered bullet list (- / • / *).
      const bulletMatch = line.text.match(BULLET_RE);
      if (bulletMatch) {
        let itemText = bulletMatch[1].trim();
        let lastLine = line;
        index += 1;
        while (index < allLines.length) {
          const candidate = allLines[index];
          if (
            candidate.cells.length > 1
            || headingKind(candidate, lastLine, allLines[index + 1] || null)
            || BULLET_RE.test(candidate.text)
            || ORDERED_RE.test(candidate.text)
            || SUBCLAUSE_RE.test(candidate.text)
            || BLOCKQUOTE_RE.test(candidate.text)
            || !isWrappedContinuation(lastLine, candidate)
          ) {
            break;
          }
          itemText = joinWrappedText(itemText, candidate.text);
          lastLine = candidate;
          index += 1;
        }
        const prevBlock = blocks.at(-1);
        if (prevBlock && prevBlock.type === 'ul') {
          prevBlock.items.push(itemText);
        } else {
          blocks.push({ type: 'ul', items: [itemText] });
        }
        continue;
      }

      // 5. Ordered list (1. / 2. / 3., starting at 1 or continuing current <ol>).
      const orderedMatch = line.text.match(ORDERED_RE);
      const prevBlock = blocks.at(-1);
      const expectedOrder = prevBlock && prevBlock.type === 'ol' ? prevBlock.items.length + 1 : 1;
      if (orderedMatch && (Number(orderedMatch[1]) === 1 || Number(orderedMatch[1]) === expectedOrder)) {
        let itemText = orderedMatch[2].trim();
        let lastLine = line;
        index += 1;
        while (index < allLines.length) {
          const candidate = allLines[index];
          const candOrder = candidate.text.match(ORDERED_RE);
          if (
            candidate.cells.length > 1
            || headingKind(candidate, lastLine, allLines[index + 1] || null)
            || BULLET_RE.test(candidate.text)
            || (candOrder && Number(candOrder[1]) === (prevBlock && prevBlock.type === 'ol' ? prevBlock.items.length + 2 : 2))
            || SUBCLAUSE_RE.test(candidate.text)
            || BLOCKQUOTE_RE.test(candidate.text)
            || !isWrappedContinuation(lastLine, candidate)
          ) {
            break;
          }
          itemText = joinWrappedText(itemText, candidate.text);
          lastLine = candidate;
          index += 1;
        }
        if (prevBlock && prevBlock.type === 'ol' && Number(orderedMatch[1]) === prevBlock.items.length + 1) {
          prevBlock.items.push(itemText);
        } else {
          blocks.push({ type: 'ol', items: [itemText] });
        }
        continue;
      }

      // 6. Paragraph (including numbered clauses like 1.1. ...).
      let paragraphText = line.text.trim();
      let lastLine = line;
      index += 1;
      while (index < allLines.length) {
        const candidate = allLines[index];
        const candOrder = candidate.text.match(ORDERED_RE);
        if (
          (candidate.cells.length >= 2 && index + 1 < allLines.length && allLines[index + 1].cells.length >= 2)
          || headingKind(candidate, lastLine, allLines[index + 1] || null)
          || BLOCKQUOTE_RE.test(candidate.text)
          || BULLET_RE.test(candidate.text)
          || (candOrder && Number(candOrder[1]) === 1)
          || SUBCLAUSE_RE.test(candidate.text)
          || !isWrappedContinuation(lastLine, candidate)
        ) {
          break;
        }
        paragraphText = joinWrappedText(paragraphText, candidate.text);
        lastLine = candidate;
        index += 1;
      }
      blocks.push({ type: 'p', text: paragraphText });
    }

    return blocks;
  } finally {
    await task.destroy();
  }
}

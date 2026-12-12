#!/usr/bin/env node
// scripts/check-slop.mjs - Zero-dependency Node CLI to enforce dakit anti-slop rules
// in dakit and consuming apps.
//
// Rules enforced:
//   1. No em dashes (U+2014, &mdash;, &#8212;, &#x2014;) in UI strings (HTML text,
//      UI attributes, JS/TS/JSX/TSX string literals & JSX text, CSS content strings).
//      Code comments (//, /* */, <!-- -->) are ignored.
//   2. No use of removed dakit tokens (--dk-text-xs, --dk-text-md, --dk-text-page,
//      --dk-weight-medium, --dk-weight-semibold, and removed colored border tokens).
//   3. No redundant "Semantics", "Methodology", or "Calculation definitions"
//      section headings in HTML/JSX/TSX markup; put genuinely useful context
//      in <details class="dk-details"> instead.
//
// Same file discovery as check-borders.mjs (vendored dakit assets are skipped),
// plus the same repeatable --ignore exemption:
//   node scripts/check-slop.mjs [--ignore <path>]... <paths...>

import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverFiles, parseIgnoreArgs, printIgnored, unmatchedIgnoreViolations } from "./check-borders.mjs";

export const REMOVED_TOKENS = {
  "--dk-text-xs": "--dk-text-sm",
  "--dk-text-md": "--dk-text-body",
  "--dk-text-page": "--dk-text-xl",
  "--dk-weight-medium": "--dk-weight-regular (or --dk-weight-bold)",
  "--dk-weight-semibold": "--dk-weight-bold",
  "--dk-accent-border": "--dk-border-default",
  "--dk-success-border": "--dk-border-default",
  "--dk-warning-border": "--dk-border-default",
  "--dk-danger-border": "--dk-border-default",
  "--dk-info-border": "--dk-border-default",
};

const REMOVED_TOKEN_RE = new RegExp(
  `(${Object.keys(REMOVED_TOKENS).join("|")})(?![a-zA-Z0-9_-])`,
  "g",
);

const EM_DASH_RE = /\u2014|&mdash;|&#8212;|&#x2014;/gi;
const SLOP_HEADING_RE = /<h[1-6]\b[^>]*>\s*(Semantics|Methodology|Calculation definitions)\s*<\/h[1-6]>/gi;

// Preserve line numbers by replacing every non-newline char in matched ranges with a space.
const blank = (str) => str.replace(/[^\n]/g, " ");

function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

// Strip CSS block comments (/* ... */) while preserving newlines.
function stripCssComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, blank);
}

// Strip JS/TS comments (// and /* */) while keeping string literals intact.
function stripJsComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    // String literals: single, double, template
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          i++;
          out += src[i];
        } else if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Line comment
    if (ch === "/" && next === "/") {
      const start = i;
      while (i < n && src[i] !== "\n") i++;
      out += blank(src.slice(start, i));
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      out += blank(src.slice(start, i));
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Extract JS/TS string literals (single, double, template) with their starting index.
function extractJsStrings(src) {
  const cleaned = stripJsComments(src);
  const strings = [];
  let i = 0;
  const n = cleaned.length;
  while (i < n) {
    const ch = cleaned[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i++;
      while (i < n) {
        const c = cleaned[i];
        if (c === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      strings.push({ text: cleaned.slice(start, i), start });
      continue;
    }
    i++;
  }
  return { cleaned, strings };
}

function scanRemovedTokens(file, source, cleaned, violations) {
  REMOVED_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = REMOVED_TOKEN_RE.exec(cleaned)) !== null) {
    const token = m[1];
    violations.push({
      file,
      line: lineAt(source, m.index),
      kind: "removed-token",
      reason: `removed token ${token}: use ${REMOVED_TOKENS[token]}`,
    });
  }
}

function scanEmDashes(file, source, text, baseOffset, violations) {
  EM_DASH_RE.lastIndex = 0;
  let m;
  while ((m = EM_DASH_RE.exec(text)) !== null) {
    violations.push({
      file,
      line: lineAt(source, baseOffset + m.index),
      kind: "em-dash",
      reason: `em dash (${m[0]}) in UI string: use a colon, comma, parenthesis, or separate sentence`,
    });
  }
}

function scanSlopHeadings(file, source, markup, violations) {
  SLOP_HEADING_RE.lastIndex = 0;
  let m;
  while ((m = SLOP_HEADING_RE.exec(markup)) !== null) {
    violations.push({
      file,
      line: lineAt(source, m.index),
      kind: "slop-section",
      reason: `redundant "${m[1]}" heading: omit UI/calculation repetition or use <details class="dk-details"> only where useful`,
    });
  }
}

function checkCssFile(file, source, violations) {
  const cleaned = stripCssComments(source);
  scanRemovedTokens(file, source, cleaned, violations);

  // Flag em dashes inside CSS quoted strings (e.g. content: "...").
  const strRe = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
  let m;
  while ((m = strRe.exec(cleaned)) !== null) {
    scanEmDashes(file, source, m[0], m.index, violations);
  }
}

function checkJsFile(file, source, ext, violations) {
  const { cleaned, strings } = extractJsStrings(source);
  scanRemovedTokens(file, source, cleaned, violations);

  for (const { text, start } of strings) {
    scanEmDashes(file, source, text, start, violations);
  }

  // In JSX/TSX, also scan text between tags (> ... <) outside comments/strings,
  // and flag redundant Semantics/Methodology/Calculation definitions headings.
  if (ext === ".jsx" || ext === ".tsx") {
    const textRe = />([^<>{}]+)</g;
    let m;
    while ((m = textRe.exec(cleaned)) !== null) {
      scanEmDashes(file, source, m[1], m.index + 1, violations);
    }
    scanSlopHeadings(file, source, cleaned, violations);
  }
}

function checkHtmlFile(file, source, violations) {
  // Strip HTML comments first, preserving line numbers.
  const noHtmlComments = source.replace(/<!--[\s\S]*?-->/g, blank);

  // Process <style> blocks with CSS rules, <script> blocks with JS rules,
  // and blank them out before scanning HTML markup text/attributes.
  let markup = noHtmlComments;

  markup = markup.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (full, body, offset) => {
    const bodyOffset = offset + full.indexOf(body);
    const cleanedCss = stripCssComments(body);
    // Scan removed tokens in <style>
    REMOVED_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = REMOVED_TOKEN_RE.exec(cleanedCss)) !== null) {
      const token = m[1];
      violations.push({
        file,
        line: lineAt(source, bodyOffset + m.index),
        kind: "removed-token",
        reason: `removed token ${token}: use ${REMOVED_TOKENS[token]}`,
      });
    }
    const strRe = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
    while ((m = strRe.exec(cleanedCss)) !== null) {
      scanEmDashes(file, source, m[0], bodyOffset + m.index, violations);
    }
    return blank(full);
  });

  markup = markup.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (full, body, offset) => {
    const bodyOffset = offset + full.indexOf(body);
    const { cleaned, strings } = extractJsStrings(body);
    REMOVED_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = REMOVED_TOKEN_RE.exec(cleaned)) !== null) {
      const token = m[1];
      violations.push({
        file,
        line: lineAt(source, bodyOffset + m.index),
        kind: "removed-token",
        reason: `removed token ${token}: use ${REMOVED_TOKENS[token]}`,
      });
    }
    for (const { text, start } of strings) {
      scanEmDashes(file, source, text, bodyOffset + start, violations);
    }
    return blank(full);
  });

  // Remaining markup: check removed tokens (e.g. inline style=""), em dashes, and slop headings.
  scanRemovedTokens(file, source, markup, violations);
  scanEmDashes(file, source, markup, 0, violations);
  scanSlopHeadings(file, source, markup, violations);
}

export function checkSlop(paths = [], { ignore = [] } = {}) {
  const { files, unmatched } = discoverFiles(paths, ignore);

  const violations = [...unmatchedIgnoreViolations(unmatched)];
  for (const file of files) {
    let source;
    try {
      source = readFileSync(file, "utf8");
    } catch (err) {
      console.warn(`warning: failed to read ${file}: ${err.message}`);
      continue;
    }
    const ext = extname(file).toLowerCase();
    if (ext === ".css") {
      checkCssFile(file, source, violations);
    } else if (ext === ".html" || ext === ".htm" || ext === ".vue" || ext === ".svelte") {
      checkHtmlFile(file, source, violations);
    } else {
      checkJsFile(file, source, ext, violations);
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return violations;
}

function runCli() {
  let parsed;
  try {
    parsed = parseIgnoreArgs(process.argv.slice(2));
  } catch {
    parsed = { ignore: [], rest: [] };
  }
  const { ignore, rest: args } = parsed;
  if (args.length === 0) {
    console.error("Usage: node check-slop.mjs [--ignore <path>]... <paths...>");
    process.exit(1);
  }

  printIgnored(ignore);
  const violations = checkSlop(args, { ignore });
  if (violations.length > 0) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.reason}`);
    console.error(`\nFAIL: found ${violations.length} anti-slop violation(s).`);
    process.exit(1);
  }
  console.log("PASS: no anti-slop violations found.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}

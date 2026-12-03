// The visuals engine: LinkedIn carousels and X images from JSON, in a brand, as one HTML page.
// Ported from Valeria's carousel renderer (bots-management tools/carousel-renderer).
//
// Isomorphic: the portal imports it for a live preview in a sandboxed iframe, and the backend and
// CLI import it in Node to validate JSON. It reads no files and touches no DOM; every font and
// image goes through resolveAsset(name). The page fits and checks itself when it loads (see
// page-runtime.js), and export.js turns the fitted page into PNG or PDF files in the browser.
//
// The input shape picks the format:
//   { slides: [...] }   LinkedIn carousel, 1080 x 1350 (1080 x 1080 with { square: true })
//   { images: [...] }   X carousel, 2 to 4 landscape images, 1350 x 1080
//   anything else       one X resource image, 1080 x 1350

import { escapeHtml } from "../core/html.js";
import { itemText, plain } from "./markup.js";
import { renderResource } from "./resource.js";
import { renderSlide } from "./slides.js";
import { lintBrand, lintItems, lintSequence, placeholders } from "./lint.js";
import { pageScript } from "./page-runtime.js";
import { BASE_CSS } from "./styles.js";

export { BRANDS } from "./brands.js";
export { PLACEHOLDER_IMAGE, dataUri, visualAssetNames } from "./assets.js";
export { SLIDE_TYPES } from "./slides.js";
export { LAYOUTS } from "./resource.js";

export function visualFormat(data) {
  if (Array.isArray(data.slides)) return "linkedin-carousel";
  if (Array.isArray(data.images)) return "x-carousel";
  return "x-resource";
}

// Brand values reach CSS; keep them to plain tokens so they cannot close a rule or the <style>.
const cssValue = (value) => String(value).replace(/[;{}<>"\\]/g, "");
const cssUrl = (value) => String(value).replace(/[\s"'()<>\\]/g, "");

function rootCss(brand, width, height) {
  const fonts = brand.fonts;
  const vars = {
    "--W": `${width}px`,
    "--H": `${height}px`,
    "--font-head": `"${cssValue(fonts.head.family)}"`,
    "--font-body": `"${cssValue(fonts.body.family)}"`,
    "--font-mono": `"${cssValue(fonts.mono.family)}", monospace`,
    "--head-weight": cssValue(fonts.head.weight),
    "--head-tracking": cssValue(fonts.head.tracking),
    "--body-weight": cssValue(fonts.body.weight),
    "--sub-weight": cssValue((fonts.sub || fonts.head).weight),
    "--bw": cssValue(brand.style?.borderWidth || "3px"),
  };
  return `.visual-root { ${Object.entries(vars).map(([k, v]) => `${k}: ${v};`).join(" ")} }`;
}

function themeCss(brand) {
  return Object.entries(brand.themes).map(([name, t]) => {
    const vars = {
      bg: t.bg, ink: t.ink, soft: t.soft, muted: t.muted, accent: t.accent, "accent-ink": t.accentInk,
      "accent-ring": t.ring || t.accent, prog: t.prog || t.accent, "mark-bg": t.markBg,
      "mark-pad": t.markBg === "transparent" ? "0" : "0.1em", "mark-line": t.markStyle === "underline" ? "underline" : "none",
      "mark-ink": t.markInk, kicker: t.kicker, rule: t.rule, card: t.card, "card-strong": t.cardStrong,
      "code-bg": t.codeBg, "code-ink": t.codeInk, logo: t.logo || t.ink, "node-border": t.nodeBorder || t.ink, "node-bg": t.nodeBg || t.bg,
    };
    const declarations = Object.entries(vars).map(([k, v]) => `--${k}: ${cssValue(v)};`).join(" ");
    return `.theme-${cssValue(name)} { ${declarations} background: var(--bg); color: var(--ink); }`;
  }).join("\n");
}

function fontCss(brand, resolveAsset) {
  const seen = new Set();
  return Object.values(brand.fonts)
    .filter((font) => !seen.has(font.file) && seen.add(font.file))
    .map((font) => {
      const weight = font.family.includes("Variable") ? "100 900" : font.weight;
      const src = cssUrl(resolveAsset(font.file));
      return `@font-face { font-family: "${cssValue(font.family)}"; src: url("${src}") format("woff2"); `
        + `font-weight: ${cssValue(weight)}; font-display: block; }`;
    })
    .join("\n");
}

// Builds the page for a visual.
//   data: the visual's JSON; brand: a brand definition (BRANDS.alexey, BRANDS.dtc, ...)
//   resolveAsset(name) -> URL or data: URI for a font, a brand image or an image field
// Returns { html, format, slides: [{ width, height }], alt: [string], issues: [{ level, code, msg, slide? }] }.
export function buildVisualHtml(data, brand, { resolveAsset, square = false } = {}) {
  if (typeof resolveAsset !== "function") throw new TypeError("buildVisualHtml needs a resolveAsset(name) function");
  const format = visualFormat(data);
  const items = format === "linkedin-carousel" ? data.slides : format === "x-carousel" ? data.images : [data];
  const width = format === "x-carousel" ? 1350 : 1080;
  const height = format === "x-carousel" || (format === "linkedin-carousel" && square) ? 1080 : 1350;
  const ctx = { brand, resolveAsset, problems: [] };

  const rendered = items.map((item, i) =>
    format === "linkedin-carousel" ? renderSlide(item, i, items.length, ctx) : renderResource(item, ctx, i, items.length, format === "x-carousel"));
  const perItem = lintItems({ items, rendered, format, brand, ctx });
  const issues = [
    ...lintBrand(brand),
    ...placeholders(data),
    ...lintSequence(items, format),
    ...perItem.flatMap((list, i) => list.map((issue) => ({ ...issue, slide: i + 1 }))),
  ];

  const label = format === "linkedin-carousel" ? "Slide" : "Image";
  const alt = items.map((item, i) => item.alt || `${items.length > 1 ? `${label} ${i + 1} of ${items.length}: ` : ""}${itemText(item)}`);
  const fontSpecs = [...new Set(Object.values(brand.fonts).map((f) => `${cssValue(f.weight)} 40px "${cssValue(f.family)}"`))];
  const title = data.title || data.resourceTitle || (data.images && data.images[0] && data.images[0].resourceTitle) || "visual";
  const css = [rootCss(brand, width, height), fontCss(brand, resolveAsset), BASE_CSS, themeCss(brand)].join("\n");
  const html = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${escapeHtml(plain(title))}</title>
<style>
${css}
</style></head><body class="visual-root">
${rendered.filter((r) => r.html).map((r) => r.html).join("\n")}
<script>
${pageScript({ minScale: 0.62, minFill: 0.42, minFont: brand.minFont, fonts: fontSpecs })}
</script>
</body></html>
`;
  return { html, format, slides: items.map(() => ({ width, height })), alt, issues };
}

// Markup helpers shared by the carousel slides and the X images: inline text markup,
// field tracking, and the author header, footer image and watermark.

import { escapeHtml } from "../core/html.js";
import { ICON_BODIES } from "./icons.js";

// Inline markup: **highlight**, `code`, and \n for a line break.
export function inline(value) {
  return escapeHtml(value)
    .replace(/\*\*(.+?)\*\*/g, "<mark>$1</mark>")
    .replace(/`(.+?)`/g, "<code>$1</code>")
    .replace(/\n/g, "<br>");
}

// Lets a long URL wrap after a slash, dash or dot.
export const breakable = (html) => html.replace(/(?<!<)([/\-.])(?!>)/g, "$1<wbr>");

export const plain = (value) => String(value).replace(/\*\*|`/g, "");

const IGNORED_KEYS = new Set(["type", "theme", "variant", "notes", "alt"]);

// Templates read fields through `f`, which records each field used, so the lint can
// report any field that never reached the image.
export function fields(item) {
  const used = new Set();
  const f = (key) => {
    used.add(key);
    return item[key];
  };
  const unused = () =>
    Object.keys(item).filter((key) => !used.has(key) && !IGNORED_KEYS.has(key) && item[key] !== "" && item[key] != null);
  return { f, unused };
}

export const kicker = (value, ctx) => (value ? `<div class="kicker ${ctx.brand.kickerStyle}">${inline(value)}</div>` : "");
export const opt = (cls, value) => (value ? `<div class="${cls}">${inline(value)}</div>` : "");

// Sub-items under a diagram node, for example the tools an agent calls.
export const chips = (items) =>
  items && items.length ? `<div class="chips">${items.map((c) => `<span class="chip">${inline(c)}</span>`).join("")}</div>` : "";

// A Lucide icon inlined so it takes the theme colour, or '' and a problem note when the
// name is not in the generated allowlist (scripts/generate-visual-icons.mjs).
export function icon(name, ctx) {
  if (!name) return "";
  const body = Object.hasOwn(ICON_BODIES, name) ? ICON_BODIES[name] : null;
  if (!body) {
    ctx.problems.push(`unknown icon "${name}": use one of ${Object.keys(ICON_BODIES).slice(0, 12).join(", ")}, ...`);
    return "";
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"`
    + ` stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  return `<span class="ico">${svg}</span>`;
}

// An image field (photo, image, host.photo): resolveAsset turns its name into a URL or data: URI.
export const imageSrc = (name, ctx) => escapeHtml(ctx.resolveAsset(name));

// The author image: a photo, or (imageMode "mask") a one-colour SVG logo inlined and tinted per theme with --logo.
export function authorImage(ctx, cls) {
  const author = ctx.brand.author;
  if (author.imageMode === "mask") return `<span class="${cls} mask">${ctx.brand.logoSvg}</span>`;
  return `<img class="${cls} ${author.imageShape}" src="${imageSrc(author.image, ctx)}" alt="">`;
}

// The brand mark, large and faint, on the themes the brand lists (DTC: blue and dark slides).
export function watermark(ctx, theme) {
  const mark = ctx.brand.watermark;
  return mark && mark.themes.includes(theme) && ctx.brand.logoSvg ? `<span class="watermark">${ctx.brand.logoSvg}</span>` : "";
}

export function header(ctx, nameOverride) {
  const author = ctx.brand.author;
  return `<header class="hdr">${authorImage(ctx, "hdr-img")}<div><div class="hdr-name">${escapeHtml(nameOverride || author.name)}</div>`
    + `<div class="hdr-meta">${escapeHtml(author.meta)}</div></div></header>`;
}

// Plain text of a slide or X image in reading order, for alt text and word budgets.
const NON_TEXT_KEYS = new Set(["type", "theme", "variant", "notes", "alt", "image", "photo", "highlight", "lang", "layout", "icon"]);
export function itemText(item) {
  const out = [];
  const walk = (value, key) => {
    if (NON_TEXT_KEYS.has(key)) return;
    if (typeof value === "string") out.push(plain(value));
    else if (Array.isArray(value)) value.forEach((x) => walk(x));
    else if (value && typeof value === "object") Object.entries(value).forEach(([k, x]) => walk(x, k));
  };
  walk(item);
  return out.join(" ").replace(/\s+/g, " ").trim();
}

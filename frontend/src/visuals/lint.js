// Static QA on the JSON and the brand, with no browser: unknown types and fields, word budgets,
// item counts, periods after phrases, the account owner shown twice, event fields, links and
// brand contrast. The page script adds the checks that need layout (overflow, font sizes, fonts).
//
// An issue is { level: "error" | "warn", code, msg, slide? } where slide is 1-based.

import { itemText, plain } from "./markup.js";
import { LIMITS, OPTIONAL } from "./resource.js";

// Headings and labels: phrases, so no period at the end (a title of two or more sentences may keep its periods).
const HEADING_KEYS = new Set([
  "kicker", "title", "resourceTitle", "swipeLabel", "label", "heading", "marker", "value",
  "name", "role", "author", "month", "day", "weekday", "time", "edge", "loop", "action", "cta",
]);
// Running text: may be a sentence (period) or a phrase (no period). A short one with a period is worth a look.
const PROSE_KEYS = new Set(["subtitle", "sub", "body", "caption", "source", "where"]);
const SKIP_KEYS = new Set([
  "type", "layout", "theme", "variant", "notes", "alt", "photo", "image", "icon", "url", "lang", "code", "highlight", "neutral", "brand",
]);

const endsWithPeriod = (s) => /[^.]\.$/.test(plain(s).trim());
const sentenceCount = (s) => plain(s).trim().split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/).length;
const wordCount = (s) => plain(s).trim().split(/\s+/).filter(Boolean).length;
const short = (s) => (plain(s).length > 50 ? `${plain(s).slice(0, 47)}...` : plain(s));

function punctuation(item, add) {
  const walk = (value, key) => {
    if (SKIP_KEYS.has(key)) return;
    if (typeof value === "string") {
      if (!endsWithPeriod(value) || sentenceCount(value) > 1) return;
      if (HEADING_KEYS.has(key)) add("error", `"${short(value)}" (${key}) is a phrase: drop the period at the end`);
      else if (PROSE_KEYS.has(key) && wordCount(value) <= 6) add("warn", `"${short(value)}" (${key}): if it has no verb, it is a phrase: drop the period`);
      return;
    }
    if (Array.isArray(value)) {
      listConsistency(value, key, add);
      value.forEach((x) => walk(x, Array.isArray(x) ? key : typeof x === "string" ? `${key} item` : key));
      return;
    }
    if (value && typeof value === "object") for (const [k, x] of Object.entries(value)) walk(x, k);
  };
  walk(item, null);
}

// Items of one list all end the same way: all with a period or all without.
function listConsistency(arr, key, add) {
  const groups = { [key]: arr.filter((x) => typeof x === "string") };
  for (const k of ["title", "heading", "label", "body", "sub"]) {
    groups[`${key} ${k}`] = arr.map((x) => x && typeof x === "object" && !Array.isArray(x) && x[k]).filter(Boolean);
  }
  for (const [name, list] of Object.entries(groups)) {
    if (list.length < 2) continue;
    const dotted = list.filter(endsWithPeriod).length;
    if (dotted && dotted < list.length) add("error", `${name}: ${dotted} of ${list.length} end with a period; end them all the same way`);
  }
}

// The header (carousel) and footer (X image) already show the account owner's name and photo.
function ownerTwice(item, kind, ctx, add) {
  const author = ctx.brand.author;
  const where = ctx.where;
  const people = [];
  if (kind === "person") people.push({ photo: item.photo, name: item.name });
  if (kind === "quote") people.push({ photo: item.photo, name: item.author });
  if (kind === "event" && item.host) people.push({ photo: item.host.photo, name: item.host.name });
  for (const person of people) {
    const samePhoto = person.photo && author.imageMode !== "mask" && person.photo === author.image;
    const sameName = person.name && plain(person.name).trim() === author.name;
    if (samePhoto || sameName) {
      add("error", `${author.name} is already in the ${where} of every image: don't show them again on a ${kind} ${where === "header" ? "slide" : "image"}`);
    }
  }
}

function eventFields(item, add) {
  if (item.time != null && !/\d/.test(plain(item.time))) {
    add("error", `event time "${short(item.time)}" is not a time: write the time, or leave "time" out and say what the date is in the title ("Last day to apply")`);
  }
  if (item.day != null && !/^\d{1,2}$/.test(plain(item.day).trim())) add("error", `event day "${short(item.day)}" must be the day of the month (1 to 31)`);
}

// The design checks on one slide or X image: periods, the owner shown twice, event fields.
export function lintItem(item, kind, ctx) {
  const issues = [];
  const add = (level, msg) => issues.push({ level, code: "design", msg });
  punctuation(item, add);
  ownerTwice(item, kind, ctx, add);
  if (kind === "event") eventFields(item, add);
  return issues;
}

// WCAG contrast ratio between two hex colours.
export function contrast(a, b) {
  const lum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

export function lintBrand(brand) {
  const issues = [];
  for (const [name, t] of Object.entries(brand.themes)) {
    const pairs = [
      ["ink", t.ink, t.bg, 4.5],
      ["soft", t.soft, t.bg, 4.5],
      ["muted", t.muted, t.bg, 4.5],
      ["accentInk on accent", t.accentInk, t.accent, 4.5],
      ["kicker", t.kicker, t.bg, 3],
      ["mark", t.markInk, t.markBg === "transparent" ? t.bg : t.markBg, 3],
      ["code", t.codeInk, t.codeBg, 4.5],
    ];
    for (const [label, fg, bg, min] of pairs) {
      const ratio = contrast(fg, bg);
      if (ratio < min) issues.push({ level: "error", code: "contrast", msg: `theme "${name}": ${label} contrast ${ratio.toFixed(2)} is below ${min}` });
    }
  }
  return issues;
}

export function placeholders(data) {
  const out = [];
  const walk = (value, path) => {
    if (typeof value === "string" && /\{\{.*?\}\}|TODO|TBD/.test(value)) out.push(`${path}: "${value}"`);
    else if (Array.isArray(value)) value.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (value && typeof value === "object") Object.entries(value).forEach(([k, x]) => walk(x, path ? `${path}.${k}` : k));
  };
  walk(data, "");
  return out.map((at) => ({ level: "error", code: "placeholder", msg: `unfilled placeholder at ${at}` }));
}

// Too many or too few items for the layout or slide type.
function itemCount(item, kind, carousel) {
  const [key, max] = LIMITS[kind] || [];
  if (!key) return [];
  const n = (item[key] || []).length;
  const optional = OPTIONAL.has(kind) && n === 0;
  const issue = (msg) => [{ level: "error", code: "items", msg }];
  if (carousel) return n > max || (n < 2 && !optional) ? issue(`${n} ${key} on a ${kind} slide; it holds 2 to ${max}`) : [];
  if (n > max) return issue(`${n} ${key} in the ${kind} layout; it holds at most ${max}: merge or cut`);
  if (n < 2 && !optional) return issue(`the ${kind} layout needs at least 2 ${key}`);
  return [];
}

// Issues for each rendered slide or image, from its render result and its JSON.
export function lintItems({ items, rendered, format, brand, ctx }) {
  const carousel = format === "linkedin-carousel";
  return items.map((item, i) => {
    const r = rendered[i];
    const issues = [];
    if (r.error) issues.push({ level: "error", code: "type", msg: r.error });
    for (const p of r.problems || []) issues.push({ level: "error", code: "icon", msg: p });
    for (const k of r.unused || []) issues.push({ level: "error", code: "unrendered", msg: `field "${k}" is not drawn by the ${r.layout || r.type} template` });
    const kind = carousel ? item.type : item.layout || "list";
    issues.push(...lintItem(item, kind, { ...ctx, where: carousel ? "header" : "footer" }));
    issues.push(...itemCount(item, kind, carousel));
    if (!carousel && /https?:\/\/|www\./.test(JSON.stringify(item))) {
      issues.push({ level: "error", code: "link", msg: "a link in the image cannot be clicked: put it in the post copy" });
    }
    const budgetKey = carousel ? item.type : "x-resource";
    const words = itemText(item).split(" ").filter(Boolean).length;
    const budget = brand.budgets[budgetKey];
    if (budget && words > budget) issues.push({ level: "error", code: "words", msg: `${words} words, budget for ${budgetKey} is ${budget}` });
    return issues;
  });
}

// Checks on the whole post: length, the opening slide, neighbouring slides of the same type.
export function lintSequence(items, format) {
  const issues = [];
  if (format === "x-carousel") {
    if (items.length < 2 || items.length > 4) issues.push({ level: "error", code: "length", msg: `${items.length} images; an X post takes 2 to 4` });
    if ((items[0] || {}).layout !== "cover") {
      issues.push({ level: "warn", code: "cover", msg: "image 1 is usually a cover: it is the one people see before they swipe" });
    }
  }
  if (format === "linkedin-carousel") {
    if (items.length < 5 || items.length > 12) issues.push({ level: "warn", code: "length", msg: `${items.length} slides; aim for 6 to 10` });
    if ((items[0] || {}).type !== "cover") issues.push({ level: "error", code: "cover", msg: "slide 1 must be a cover" });
    for (let i = 1; i < items.length; i++) {
      const [a, b] = [items[i - 1].type, items[i].type];
      if (a === b && a !== "steps") {
        issues.push({ level: "warn", code: "repeat", msg: `same layout as the previous slide (${b}); vary the slide types`, slide: i + 1 });
      }
    }
  }
  return issues;
}

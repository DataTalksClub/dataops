// X resource image: one 1080 x 1350 image people bookmark. A title band, one content layout
// chosen to fit the post, and a footer with the author's photo, name and @handle.
// In an X carousel the same layouts render landscape, 1350 x 1080.

import { escapeHtml } from "../core/html.js";
import { authorImage, chips, fields, icon, imageSrc, inline, kicker, opt, plain, watermark } from "./markup.js";

const num = (i, o, ctx) => `<span class="num">${o.icon ? icon(o.icon, ctx) : i + 1}</span>`;
const asObj = (x, key) => (typeof x === "string" ? { [key]: x } : x || {});
const checkItem = (text) => `<div class="ck-item"><span class="ck-box">&#10003;</span><span>${inline(text)}</span></div>`;

// Optional strip of 2 or 3 boxes with arrows, for the core idea above a list or grid.
function flowStrip(flow) {
  if (!flow) return "";
  const nodes = flow.nodes || [];
  const boxes = nodes.map((n, i) => {
    const arrow = i ? '<span class="xr-flow-arrow">&rarr;</span>' : "";
    return `${arrow}<span class="xr-flow-node ${i === nodes.length - 1 ? "hl" : ""}">${inline(n)}</span>`;
  });
  const loop = flow.loop ? `<span class="xr-flow-loop">&#8634; ${inline(flow.loop)}</span>` : "";
  return `<div class="xr-flow">${boxes.join("")}${loop}</div>`;
}

function sections(list, ctx, grid) {
  const items = list.map((s, i) => {
    const body = s.bullets ? `<ul>${s.bullets.map((b) => `<li>${inline(b)}</li>`).join("")}</ul>` : opt("xr-body", s.body);
    return `<div class="xr-sec">${num(i, s, ctx)}<div><div class="xr-h">${inline(s.heading)}</div>${body}</div></div>`;
  });
  return `<div class="xr-sections ${grid ? "grid" : ""}">${items.join("")}</div>`;
}

// Boxes top to bottom (left to right in landscape) with icons, arrow labels, sub-items and
// an optional loop back, which the page script draws once the boxes have their size.
export function diagramFlow(nodes, loop, ctx, cls) {
  const boxes = nodes.map((n, i) => {
    const o = asObj(n, "label");
    const arrow = i < nodes.length - 1 ? `<div class="flow-arrow">${o.edge ? `<span>${inline(o.edge)}</span>` : ""}</div>` : "";
    const ico = o.icon ? `<div class="node-ico">${icon(o.icon, ctx)}</div>` : "";
    const text = `<div><div class="node-label">${inline(o.label)}</div>${opt("node-sub", o.sub)}${chips(o.children)}</div>`;
    return `<div class="node ${o.highlight ? "hl" : ""} ${o.icon ? "has-ico" : ""}">${ico}${text}</div>${arrow}`;
  });
  const loopAttr = loop ? ` data-loop="${escapeHtml(plain(loop))}"` : "";
  return `<div class="${cls}"${loopAttr}>${boxes.join("")}</div>`;
}

// Before/after with a cross and a tick; "neutral": true for two options where neither side loses.
export function compareColumns(left, right, neutral, cls) {
  const mark = (win) => (neutral ? "&bull;" : win ? "&#10003;" : "&times;");
  const col = (c, win) => {
    const items = (c.items || []).map((it) => `<div class="col-item"><span class="tick">${mark(win)}</span><span>${inline(it)}</span></div>`);
    return `<div class="col ${win && !neutral ? "win" : ""}"><div class="col-label">${inline(c.label)}</div>${items.join("")}</div>`;
  };
  return `<div class="${cls}">${col(left || {}, false)}${col(right || {}, true)}</div>`;
}

export function personLine(photo, name, role, ctx, cls = "q-author") {
  const img = photo ? `<img src="${imageSrc(photo, ctx)}" alt="">` : "";
  return `<div class="${cls}">${img}<div><div class="q-name">${inline(name)}</div>${opt("q-role", role)}</div></div>`;
}

export const LAYOUTS = {
  // First image of an X carousel: the hook, big, with no title band.
  cover: (f, ctx) =>
    `${kicker(f("kicker"), ctx)}<h1 class="xr-cover-title">${inline(f("resourceTitle"))}</h1>${opt("xr-cover-sub", f("subtitle"))}`,

  list: (f, ctx) => `${flowStrip(f("flow"))}${sections(f("sections") || [], ctx, false)}`,

  grid: (f, ctx) => `${flowStrip(f("flow"))}${sections(f("sections") || [], ctx, true)}`,

  diagram: (f, ctx) => `${diagramFlow(f("nodes") || [], f("loop"), ctx, "flow xr-diagram")}${opt("xr-caption", f("caption"))}`,

  // Weeks, phases, a roadmap: markers on a vertical line.
  timeline(f, ctx) {
    const items = (f("items") || []).map((it) => {
      const o = asObj(it, "title");
      const marker = o.icon ? icon(o.icon, ctx) : inline(o.marker || "");
      const when = o.icon && o.marker ? `<div class="tl-when">${inline(o.marker)}</div>` : "";
      return `<div class="tl-item"><div class="tl-marker">${marker}</div><div class="tl-text">${when}`
        + `<div class="xr-h">${inline(o.title)}</div>${opt("xr-body", o.body)}</div></div>`;
    });
    return `<div class="xr-timeline">${items.join("")}</div>`;
  },

  checklist: (f) =>
    `<div class="xr-check">${(f("items") || []).map((it) => checkItem(asObj(it, "text").text)).join("")}</div>${opt("xr-caption", f("caption"))}`,

  compare: (f) => `${compareColumns(f("left"), f("right"), f("neutral"), "cmp xr-cmp")}${opt("xr-caption", f("caption"))}`,

  stats(f) {
    const stats = f("stats") || [];
    const cells = stats.map((s) => `<div class="xr-stat"><div class="xr-stat-v">${inline(s.value)}</div><div class="xr-stat-l">${inline(s.label)}</div></div>`);
    return `<div class="xr-stats n${stats.length}">${cells.join("")}</div>${opt("source", f("source"))}`;
  },

  // A cheat sheet: 2 to 4 columns, up to 6 rows. The first column is the row name.
  table(f) {
    const cols = f("columns") || [];
    const rows = (f("rows") || []).map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`);
    const head = `<thead><tr>${cols.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>`;
    return `<table class="xr-table cols${cols.length}">${head}<tbody>${rows.join("")}</tbody></table>${opt("xr-caption", f("caption"))}`;
  },

  // Event card: date block, time (optional: deadlines often have none), place, optional agenda (2 to 4 items) and the host.
  event(f, ctx) {
    const host = f("host");
    const agenda = f("items") || [];
    const date = `<div class="ev-date"><div class="ev-month">${inline(f("month"))}</div><div class="ev-day">${inline(f("day"))}</div></div>`;
    const info = `<div class="ev-info"><div class="ev-weekday">${inline(f("weekday"))}</div>${opt("ev-time", f("time"))}${opt("ev-where", f("where"))}</div>`;
    const list = agenda.length ? `<div class="xr-check ev-agenda">${agenda.map(checkItem).join("")}</div>` : "";
    const hostLine = host ? personLine(host.photo, host.name, host.role, ctx, "q-author ev-host") : "";
    return `<div class="ev-card">${date}${info}</div>${list}${hostLine}`;
  },

  quote: (f, ctx) =>
    `<div class="qmark">&ldquo;</div><blockquote class="quote xr-quote">${inline(f("quote"))}</blockquote>`
    + personLine(f("photo"), f("author"), f("role"), ctx),
};


// How far sparse content may grow to fill the image. Two-column layouts grow little: their columns are narrow.
const GROW = {
  event: 1.15, cover: 1.1, compare: 1.08, table: 1.1, grid: 1.15, diagram: 1.25, list: 1.25,
  timeline: 1.25, stats: 1.3, checklist: 1.3, quote: 1.3,
};

// Limits per layout or slide type: [field, max items]. OPTIONAL lists may be left out; when present they need 2 or more.
export const OPTIONAL = new Set(["event"]);
export const LIMITS = {
  list: ["sections", 4],
  grid: ["sections", 4],
  diagram: ["nodes", 5],
  timeline: ["items", 6],
  checklist: ["items", 7],
  stats: ["stats", 4],
  table: ["rows", 6],
  event: ["items", 4],
};

const pad = (x) => String(x).padStart(2, "0");

// One X image. In an X carousel (landscape), i and n number the images and the footer shows the position.
export function renderResource(res, ctx, i = 0, n = 1, landscape = false) {
  const { f, unused } = fields(res);
  ctx.problems = [];
  const layout = f("layout") || "list";
  const tpl = Object.hasOwn(LAYOUTS, layout) ? LAYOUTS[layout] : null;
  if (!tpl) return { error: `unknown X image layout "${layout}"; use one of: ${Object.keys(LAYOUTS).join(", ")}` };
  const bandTheme = ctx.brand.resourceBand || "dark";
  const theme = res.theme || ctx.brand.defaultTheme["x-resource"] || "light";
  const isCover = layout === "cover";
  const title = isCover ? null : f("resourceTitle");
  const kick = isCover ? null : f("kicker");
  const sub = isCover ? null : f("subtitle");
  const band = title || kick
    ? `<div class="xr-band theme-${bandTheme}">${kicker(kick, ctx)}${title ? `<h1 class="xr-title">${inline(title)}</h1>` : ""}${opt("xr-sub", sub)}</div>`
    : "";
  const content = tpl(f, ctx);
  const footerText = (ctx.brand.resource || {}).footer || "";
  const right = n > 1 ? `${pad(i + 1)} / ${pad(n)}${i < n - 1 ? " &rarr;" : ""}` : inline(f("cta") || footerText);
  const author = ctx.brand.author;
  const cls = `slide xr layout-${layout} ${landscape ? "landscape" : ""} theme-${isCover ? bandTheme : theme}`;
  const html = `<section class="${cls}" data-index="${i}" data-type="x-resource" data-grow="${GROW[layout] || 1.2}">
    ${isCover ? watermark(ctx, bandTheme) : ""}
    ${band}
    <div class="content"><div class="stack">${content}</div></div>
    <footer class="xr-foot">${authorImage(ctx, "xr-foot-img")}<div class="xr-foot-who"><span class="xr-foot-name">${escapeHtml(author.name)}</span>`
    + `<span class="xr-handle">${escapeHtml(author.handle || "")}</span></div><span class="xr-save">${right}</span></footer>
  </section>`;
  return { html, type: "x-resource", layout, theme, unused: unused(), problems: ctx.problems };
}

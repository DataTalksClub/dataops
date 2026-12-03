// LinkedIn carousel slides, 1080 x 1350 (or 1080 x 1080). Each template reads fields through
// `f`, so the lint can report any field the slide never drew.

import { escapeHtml } from "../core/html.js";
import { breakable, fields, header, icon, imageSrc, inline, kicker, opt, watermark } from "./markup.js";
import { LAYOUTS, compareColumns, diagramFlow, personLine } from "./resource.js";

const titled = (f, ctx, body) => `<div class="stack">
      ${kicker(f("kicker"), ctx)}
      <h2 class="h1">${inline(f("title"))}</h2>
      ${body}
    </div>`;

// The X image layouts as carousel slides: title on top, the layout below.
const withLayout = (layout) => (f, ctx) => titled(f, ctx, `<div class="slide-body">${LAYOUTS[layout](f, ctx)}</div>`);

const TEMPLATES = {
  cover: (f, ctx) => `<div class="stack cover">
      ${kicker(f("kicker"), ctx)}
      <h1 class="h-cover">${inline(f("title"))}</h1>
      ${opt("lede", f("subtitle"))}
      <div class="swipe">${inline(f("swipeLabel") || "Swipe")} <span class="arrow">&rarr;</span></div>
    </div>`,

  statement: (f, ctx) => `<div class="stack">
      ${kicker(f("kicker"), ctx)}
      <div class="h-statement">${inline(f("text"))}</div>
      ${opt("lede", f("sub"))}
    </div>`,

  "title-paragraph": (f, ctx) => titled(f, ctx, opt("body", f("body"))),

  stat: (f, ctx) => `<div class="stack">
      ${kicker(f("kicker"), ctx)}
      <div class="stat-value">${inline(f("value"))}</div>
      <div class="stat-label">${inline(f("label"))}</div>
      ${opt("source", f("source"))}
    </div>`,

  "stats-row"(f, ctx) {
    const stats = f("stats") || [];
    const cells = stats.map((s) =>
      `<div class="stat-cell"><div class="stat-cell-value">${inline(s.value)}</div><div class="stat-cell-label">${inline(s.label)}</div></div>`);
    return titled(f, ctx, `<div class="stats n${stats.length}">${cells.join("")}</div>${opt("source", f("source"))}`);
  },

  steps(f, ctx) {
    const items = (f("items") || []).map((it, i) => {
      const o = typeof it === "string" ? { title: it } : it;
      return `<li class="step"><span class="num">${o.icon ? icon(o.icon, ctx) : i + 1}</span>`
        + `<div><div class="step-title">${inline(o.title)}</div>${opt("step-body", o.body)}</div></li>`;
    });
    return titled(f, ctx, `<ol class="steps">${items.join("")}</ol>`);
  },

  compare: (f, ctx) => titled(f, ctx, compareColumns(f("left"), f("right"), f("neutral"), "cmp")),

  diagram: (f, ctx) => titled(f, ctx, `${diagramFlow(f("nodes") || [], f("loop"), ctx, "flow")}${opt("caption", f("caption"))}`),

  code(f, ctx) {
    const lang = f("lang") ? `<div class="code-lang">${escapeHtml(f("lang"))}</div>` : "";
    return titled(f, ctx, `<div class="codebox">${lang}<pre>${escapeHtml(f("code"))}</pre></div>${opt("caption", f("caption"))}`);
  },

  quote: (f, ctx) => `<div class="stack">
      <div class="qmark">&ldquo;</div>
      <blockquote class="quote">${inline(f("quote"))}</blockquote>
      ${personLine(f("photo"), f("author"), f("role"), ctx)}
    </div>`,

  person: (f, ctx) => `<div class="stack person">
      ${kicker(f("kicker"), ctx)}
      <img class="person-photo" src="${imageSrc(f("photo"), ctx)}" alt="">
      <h2 class="h1">${inline(f("name"))}</h2>
      ${opt("person-role", f("role"))}
      ${opt("body", f("body"))}
    </div>`,

  image: (f, ctx) => `<div class="stack">
      ${kicker(f("kicker"), ctx)}
      ${opt("h1", f("title"))}
      <div class="img-wrap"><img src="${imageSrc(f("image"), ctx)}" alt=""></div>
      ${opt("caption", f("caption"))}
    </div>`,

  timeline: withLayout("timeline"),
  table: withLayout("table"),
  checklist: withLayout("checklist"),
  grid: withLayout("grid"),
  event: withLayout("event"),

  // No author photo or logo here: the header already shows it on every slide.
  outro(f, ctx) {
    const url = f("url");
    const link = url ? `<div class="url">${breakable(escapeHtml(url.replace(/^https?:\/\//, "")))}</div>` : "";
    return `<div class="stack outro">
      <h2 class="h1">${inline(f("title"))}</h2>
      ${opt("body", f("body"))}
      ${link}
      <div class="action">${inline(f("action") || ctx.brand.outro.action)}</div>
    </div>`;
  },
};

export const SLIDE_TYPES = Object.keys(TEMPLATES);

const pad = (x) => String(x).padStart(2, "0");

// The cover has its own big swipe button, so its footer shows only the page number.
function footer(i, n, type) {
  const pct = Math.round(((i + 1) / n) * 100);
  const swipe = i < n - 1 && type !== "cover" ? '<span class="swipe-mini">Swipe &rarr;</span>' : "";
  return `<footer class="ftr"><div class="prog"><i style="width:${pct}%"></i></div>`
    + `<div class="ftr-row"><span>${pad(i + 1)} / ${pad(n)}</span>${swipe}</div></footer>`;
}

export function renderSlide(slide, i, n, ctx) {
  const type = slide.type;
  const tpl = Object.hasOwn(TEMPLATES, type) ? TEMPLATES[type] : null;
  if (!tpl) return { error: `unknown slide type "${type}"; use one of: ${SLIDE_TYPES.join(", ")}` };
  const { f, unused } = fields(slide);
  ctx.problems = [];
  const theme = slide.theme || ctx.brand.defaultTheme[type] || "light";
  const content = tpl(f, ctx);
  const html = `<section class="slide t-${type} theme-${theme}" data-index="${i}" data-type="${type}">
    ${watermark(ctx, theme)}
    ${header(ctx)}
    <div class="content">${content}</div>
    ${footer(i, n, type)}
  </section>`;
  return { html, type, theme, unused: unused(), problems: ctx.problems };
}

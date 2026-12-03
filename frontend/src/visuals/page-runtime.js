// The script inside a rendered visual page. It fits each slide, draws diagram loops, measures the
// result for QA, reports it, and exports the fitted slides as PNG or PDF on request.
//
// These functions never run in this module: pageScript() serialises them into the page with
// Function.prototype.toString, so each one may use only its arguments, browser globals and the
// other functions listed in RUNTIME.
//
// Page contract (see export.js for the parent side):
//   window.__visualReady = true and window.__visualReport = report once fitting is done
//   window.__visualExport({ format: "png" | "pdf" }) -> Promise<Blob[]>
//   messages from the parent: { type: "visual-report-request" } and { type: "visual-export", id, format }
//   messages to the parent: { type: "visual-report", report } and { type: "visual-export-result", id, blobs | error }

async function fitAndCheck(opts) {
  const results = [];
  const overflows = (content) => {
    if (content.scrollHeight > content.clientHeight + 1) return true;
    const box = content.getBoundingClientRect();
    for (const el of content.querySelectorAll("*")) {
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== "visible") return true;
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > box.right + 1 || r.left < box.left - 1)) return true;
    }
    return false;
  };
  const setScale = (content, k) => content.style.setProperty("--k", k);

  for (const slide of document.querySelectorAll(".slide")) {
    const content = slide.querySelector(".content");
    const issues = [];
    let k = 1;
    setScale(content, k);
    // Big numbers stay on one line: shrink the number itself to the content width first.
    for (const v of slide.querySelectorAll(".stat-value")) {
      const ratio = content.clientWidth / v.scrollWidth;
      if (ratio < 1) v.style.fontSize = `${parseFloat(getComputedStyle(v).fontSize) * ratio * 0.98}px`;
    }
    while (overflows(content) && k > opts.minScale) {
      k = Math.round((k - 0.03) * 100) / 100;
      setScale(content, k);
    }
    // Sparse X images grow to fill the space, within the layout's limit.
    if (slide.dataset.type === "x-resource" && k === 1) {
      const stack = content.querySelector(".stack");
      const filled = () => stack.getBoundingClientRect().height / content.clientHeight;
      const maxGrow = Number(slide.dataset.grow || 1.2);
      while (k < maxGrow && filled() < 0.8) {
        k = Math.round((k + 0.04) * 100) / 100;
        setScale(content, k);
        if (overflows(content)) {
          k = Math.round((k - 0.04) * 100) / 100;
          setScale(content, k);
          break;
        }
      }
    }
    if (overflows(content)) {
      issues.push({ level: "error", code: "overflow", msg: "text does not fit even at the minimum size: cut words or split the slide" });
    }

    const flow = slide.querySelector(".flow[data-loop]");
    if (flow) drawLoop(slide, flow);

    // The X image flow strip must stay on one line.
    const stripNodes = [...slide.querySelectorAll(".xr-flow-node")];
    if (stripNodes.length && new Set(stripNodes.map((n) => Math.round(n.getBoundingClientRect().top))).size > 1) {
      issues.push({ level: "error", code: "flow", msg: "the flow strip wraps to a second line: use shorter node labels (1 or 2 words) or fewer nodes" });
    }

    // Minimum font size for readable text (header, footer and labels use a lower floor).
    const meta = ".hdr, .ftr, .kicker, .source, .code-lang, .col-label, .flow-arrow, .loop-label, .xr-cta, .action, .url, .num, .person-role,"
      + " .xr-foot, .xr-flow-loop, .tl-when, .xr-table th, .chip, .q-role, .ev-month, .tl-marker";
    const walker = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT);
    let small = null;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent.trim()) continue;
      const el = node.parentElement;
      const size = parseFloat(getComputedStyle(el).fontSize);
      const floor = el.closest(meta) ? opts.minFont.meta : slide.dataset.type === "x-resource" ? opts.minFont.resource : opts.minFont.body;
      if (size < floor - 0.5 && (!small || size < small.size)) small = { size: Math.round(size), floor, text: node.textContent.trim().slice(0, 40) };
    }
    if (small) issues.push({ level: "error", code: "font-size", msg: `text at ${small.size}px is below the ${small.floor}px minimum ("${small.text}")` });

    // How much of the content area the content fills; a lot of empty space reads as unfinished.
    const stack = content.querySelector(".stack");
    const fill = stack ? stack.getBoundingClientRect().height / content.clientHeight : 0;
    if (fill < opts.minFill && slide.dataset.type !== "x-resource") {
      const msg = `content fills only ${Math.round(fill * 100)}% of the slide height: add a visual, or use a bigger type (statement, stat)`;
      issues.push({ level: "warn", code: "empty", msg });
    }

    // Broken images, and inline logos that drew nothing.
    for (const m of slide.querySelectorAll(".mask")) {
      const svg = m.querySelector("svg");
      if (!svg || !svg.getBoundingClientRect().width) issues.push({ level: "error", code: "image", msg: "logo did not render" });
    }
    for (const img of slide.querySelectorAll("img")) {
      if (!img.complete || !img.naturalWidth) {
        issues.push({ level: "error", code: "image", msg: `image did not load: ${img.getAttribute("src").slice(0, 80)}` });
      }
    }
    results.push({ index: Number(slide.dataset.index), type: slide.dataset.type, scale: k, fill: Math.round(fill * 100) / 100, issues });
  }

  // Load every brand font explicitly: Chrome loads a face only when some text uses it.
  await Promise.all(opts.fonts.map((spec) => document.fonts.load(spec).catch(() => null)));
  const fonts = opts.fonts.map((spec) => ({ spec, ok: document.fonts.check(spec) }));
  const issues = [
    ...fonts.filter((f) => !f.ok).map((f) => ({ level: "error", code: "font", msg: `brand font not loaded: ${f.spec}` })),
    ...results.flatMap((r) => r.issues.map((issue) => ({ ...issue, slide: r.index + 1 }))),
  ];
  return { ok: !issues.some((issue) => issue.level === "error"), slides: results, fonts, issues };
}

// Diagram loop: a dashed arrow from the last node back to the first, on the right side
// (or underneath, when the diagram runs left to right).
function drawLoop(slide, flow) {
  const nodes = flow.querySelectorAll(".node");
  const fr = flow.getBoundingClientRect();
  const first = nodes[0].getBoundingClientRect();
  const last = nodes[nodes.length - 1].getBoundingClientRect();
  const style = getComputedStyle(slide);
  const color = style.getPropertyValue("--kicker");
  const label = document.createElement("div");
  label.className = "loop-label";
  label.textContent = flow.dataset.loop;
  flow.appendChild(label);
  let d;
  let lx;
  let ly;
  if (getComputedStyle(flow).flexDirection === "row") {
    // Under the row: from the last node's bottom, left, and up into the first node.
    const xA = first.left + first.width / 2 - fr.left;
    const xB = last.left + last.width / 2 - fr.left;
    const y0 = last.bottom - fr.top;
    const yb = y0 + 70;
    d = `M${xB} ${y0} V${yb - 24} Q${xB} ${yb} ${xB - 24} ${yb} H${xA + 24} Q${xA} ${yb} ${xA} ${yb - 24} V${first.bottom - fr.top + 6}`;
    label.style.width = "auto";
    label.style.whiteSpace = "nowrap";
    lx = (xA + xB) / 2 - label.offsetWidth / 2;
    ly = yb - label.offsetHeight / 2;
  } else {
    const x0 = last.right - fr.left;
    const yA = first.top + first.height / 2 - fr.top;
    const yB = last.top + last.height / 2 - fr.top;
    const xr = x0 + 70;
    d = `M${x0} ${yB} H${xr - 24} Q${xr} ${yB} ${xr} ${yB - 24} V${yA + 24} Q${xr} ${yA} ${xr - 24} ${yA} H${x0 + 6}`;
    lx = xr - 70 + 6;
    ly = (yA + yB) / 2 - label.offsetHeight / 2;
  }
  const id = `lh${slide.dataset.index}`;
  const marker = `<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">`
    + `<path d="M0 0L10 5L0 10z" fill="${color}"/></marker>`;
  const path = `<path d="${d}" fill="none" stroke="${color}" stroke-width="5" stroke-dasharray="14 10" marker-end="url(#${id})"/>`;
  flow.insertAdjacentHTML("afterbegin", `<svg class="loop-svg" width="${fr.width}" height="${fr.height}"><defs>${marker}</defs>${path}</svg>`);
  label.style.left = `${lx}px`;
  label.style.top = `${ly}px`;
  label.style.background = style.getPropertyValue("--bg");
}

// Draws one fitted slide onto a canvas at its exact pixel size: the slide and the page's styles
// (fonts and images already inlined as data: URIs) go into an SVG foreignObject, which the
// browser renders as an image. This is the technique html-to-image and modern-screenshot use.
async function slideToCanvas(slide) {
  const width = slide.offsetWidth;
  const height = slide.offsetHeight;
  const wrapper = document.createElement("div");
  wrapper.className = "visual-root";
  const style = document.createElement("style");
  style.textContent = [...document.querySelectorAll("style")].map((s) => s.textContent).join("\n");
  wrapper.append(style, slide.cloneNode(true));
  const xhtml = new XMLSerializer().serializeToString(wrapper);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`
    + `<foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0, width, height);
  // The SVG image lays out its fonts asynchronously on first use: draw again once it has.
  await new Promise((resolve) => setTimeout(resolve, 50));
  context.clearRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  return canvas;
}

function canvasBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error(`canvas could not encode ${type}`))), type, quality);
  });
}

// A minimal PDF: one JPEG image per page, each page the slide's size (1px = 0.75pt, as Chrome prints).
async function writePdf(pages) {
  const encoder = new TextEncoder();
  const chunks = [];
  const offsets = [];
  let length = 0;
  const push = (part) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (n, ...parts) => {
    offsets[n] = length;
    push(`${n} 0 obj\n`);
    parts.forEach(push);
    push("\nendobj\n");
  };
  push("%PDF-1.4\n");
  const kids = pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((page, i) => {
    const [pageId, imageId, contentId] = [3 + i * 3, 4 + i * 3, 5 + i * 3];
    const w = page.width * 0.75;
    const h = page.height * 0.75;
    const draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    object(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >>`
      + ` /Contents ${contentId} 0 R >>`);
    object(imageId, `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB`
      + ` /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`, page.jpeg, "\nendstream");
    object(contentId, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  });
  const xref = length;
  const count = 3 + pages.length * 3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: "application/pdf" });
}

// Exports every fitted slide: one PNG per slide, or one PDF with a page per slide.
async function exportSlides({ format = "png" } = {}) {
  if (format !== "png" && format !== "pdf") throw new Error(`unknown export format "${format}": use png or pdf`);
  const slides = [...document.querySelectorAll(".slide")];
  const external = [...document.querySelectorAll("img")].find((img) => !img.getAttribute("src").startsWith("data:"));
  if (external) throw new Error(`image is not inlined as a data: URI, so it cannot be exported: ${external.getAttribute("src").slice(0, 80)}`);
  const canvases = [];
  for (const slide of slides) canvases.push(await slideToCanvas(slide));
  if (format === "png") return Promise.all(canvases.map((canvas) => canvasBlob(canvas, "image/png")));
  const pages = [];
  for (const canvas of canvases) {
    const jpeg = new Uint8Array(await (await canvasBlob(canvas, "image/jpeg", 0.95)).arrayBuffer());
    pages.push({ jpeg, width: canvas.width, height: canvas.height });
  }
  return [await writePdf(pages)];
}

function bootVisualPage(opts) {
  const ready = (async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((img) => img.decode().catch(() => null)));
    const report = await fitAndCheck(opts);
    window.__visualReport = report;
    window.__visualReady = true;
    return report;
  })();
  window.__visualExport = async (options) => {
    await ready;
    return exportSlides(options);
  };
  const embedded = window.parent !== window;
  const reply = (message) => window.parent.postMessage(message, "*");
  window.addEventListener("message", async (event) => {
    const message = event.data || {};
    if (!embedded || event.source !== window.parent) return;
    if (message.type === "visual-report-request") reply({ type: "visual-report", report: await ready });
    if (message.type !== "visual-export") return;
    try {
      reply({ type: "visual-export-result", id: message.id, blobs: await window.__visualExport({ format: message.format }) });
    } catch (error) {
      reply({ type: "visual-export-result", id: message.id, error: String(error && error.message ? error.message : error) });
    }
  });
  if (embedded) ready.then((report) => reply({ type: "visual-report", report }));
}

const RUNTIME = [fitAndCheck, drawLoop, slideToCanvas, canvasBlob, writePdf, exportSlides, bootVisualPage];

// The page's <script> body. opts: { minScale, minFill, minFont: { body, meta, resource }, fonts: [CSS font specs] }.
export function pageScript(opts) {
  const json = JSON.stringify(opts).replace(/</g, "\\u003c");
  return `${RUNTIME.map(String).join("\n\n")}\n\nbootVisualPage(${json});\n`;
}

// Visual Lab: paste a visual's JSON, see it rendered by the visuals engine in a sandboxed iframe
// with its QA report, and download the fitted slides as PNG or PDF. A standalone page for trying
// the engine before it is wired into the promotion workspace.

import { escapeHtml } from "./core/html.js";
import { BRANDS, buildVisualHtml } from "./visuals/index.js";
import { exportVisual, loadVisualAssets, showVisual } from "./visuals/export.js";

const SAMPLE = {
  slides: [
    { type: "cover", kicker: "Agentic engineering", title: "Use agents to **control** agents", subtitle: "One writes the code, another reviews it" },
    { type: "statement", text: "Agents say **done** long before the work is done" },
    { type: "outro", title: "Try it on your **next task**" },
  ],
};

const $ = (id) => document.getElementById(id);
const status = $("visual-lab-status");
const frame = $("visual-lab-frame");
let rendered = null;

function showIssues(issues) {
  $("visual-lab-issues").innerHTML = issues
    .map((issue) => `<li>${escapeHtml(issue.level)}${issue.slide ? ` · slide ${issue.slide}` : ""} · ${escapeHtml(issue.msg)}</li>`)
    .join("");
}

async function render() {
  $("visual-lab-png").disabled = true;
  $("visual-lab-pdf").disabled = true;
  let data;
  try {
    data = JSON.parse($("visual-lab-json").value);
  } catch (error) {
    status.textContent = `Invalid JSON: ${error.message}`;
    return;
  }
  status.textContent = "Rendering…";
  const brand = BRANDS[$("visual-lab-brand").value];
  const resolveAsset = await loadVisualAssets(data, brand);
  const built = buildVisualHtml(data, brand, { resolveAsset, square: $("visual-lab-square").checked });
  const report = await showVisual(frame, built.html);
  const [width, height] = [built.slides[0].width, built.slides[0].height];
  frame.width = String(width + 20);
  frame.height = String((height + 40) * built.slides.length);
  const issues = [...built.issues, ...report.issues];
  showIssues(issues);
  status.textContent = issues.some((issue) => issue.level === "error") ? "Rendered with errors" : "Rendered";
  rendered = built;
  $("visual-lab-png").disabled = false;
  $("visual-lab-pdf").disabled = false;
}

async function download(format) {
  if (!rendered) return;
  status.textContent = `Exporting ${format.toUpperCase()}…`;
  const blobs = await exportVisual(frame, { format });
  blobs.forEach((blob, i) => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = format === "pdf" ? `${rendered.format}.pdf` : `${rendered.format}-${String(i + 1).padStart(2, "0")}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  status.textContent = "Exported";
}

const fail = (error) => {
  status.textContent = `Failed: ${error.message}`;
};

$("visual-lab-brand").innerHTML = Object.keys(BRANDS).map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
$("visual-lab-json").value = JSON.stringify(SAMPLE, null, 2);
$("visual-lab-form").addEventListener("submit", (event) => {
  event.preventDefault();
  render().catch(fail);
});
$("visual-lab-png").addEventListener("click", () => download("png").catch(fail));
$("visual-lab-pdf").addEventListener("click", () => download("pdf").catch(fail));
document.documentElement.dataset.pageReady = "true";
render().catch(fail);

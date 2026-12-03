// Browser side of the visuals engine: load the assets a visual needs as data: URIs, show the page
// in a sandboxed iframe, read its QA report, and export the fitted slides as PNG or PDF.
//
// The page renders and exports itself (page-runtime.js): the iframe is sandboxed with scripts
// only, so it has an opaque origin and the parent talks to it through postMessage. Everything
// the page draws is a data: URI, so the export canvas is never tainted and matches the preview.

import { PLACEHOLDER_IMAGE, dataUri, isBrandAsset, isEngineAsset, visualAssetNames } from "./assets.js";

async function fetchDataUri(url, name, fetchImpl) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`could not load ${name}: HTTP ${response.status}`);
  return dataUri(new Uint8Array(await response.arrayBuffer()), name);
}

// Fetches every asset the visual uses and returns a synchronous resolveAsset for buildVisualHtml.
//   brandImages: { "brands/alexey/avatar.jpg": url } for brand images (from config, later S3);
//   a brand image with no entry gets PLACEHOLDER_IMAGE.
// Image fields that are URLs are fetched too (they need CORS); one that fails stays a URL, and the
// page reports it as an image that did not load.
export async function loadVisualAssets(data, brand, { brandImages = {}, fetchImpl = fetch } = {}) {
  const resolved = new Map();
  await Promise.all(visualAssetNames(data, brand).map(async (name) => {
    if (name.startsWith("data:")) return;
    if (isEngineAsset(name)) {
      resolved.set(name, await fetchDataUri(new URL(`./${name}`, import.meta.url), name, fetchImpl));
    } else if (isBrandAsset(name)) {
      const url = brandImages[name];
      resolved.set(name, url ? await fetchDataUri(url, name, fetchImpl) : PLACEHOLDER_IMAGE);
    } else {
      resolved.set(name, await fetchDataUri(name, name, fetchImpl).catch(() => name));
    }
  }));
  return (name) => resolved.get(name) || name;
}

function awaitMessage(iframe, matches, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      reject(new Error(`the visual did not answer the ${what} within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    function onMessage(event) {
      if (event.source !== iframe.contentWindow || !matches(event.data || {})) return;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(event.data);
    }
    window.addEventListener("message", onMessage);
  });
}

// Shows a page from buildVisualHtml in the iframe and resolves with its QA report once the
// slides are fitted: { ok, slides: [{ index, type, scale, fill, issues }], fonts: [{ spec, ok }], issues }.
export function showVisual(iframe, html, { timeoutMs = 30000 } = {}) {
  iframe.setAttribute("sandbox", "allow-scripts");
  const report = awaitMessage(iframe, (m) => m.type === "visual-report", timeoutMs, "report");
  iframe.srcdoc = html;
  return report.then((message) => message.report);
}

// Asks a visual that is already showing for its QA report again.
export function visualReport(iframe, { timeoutMs = 30000 } = {}) {
  const report = awaitMessage(iframe, (m) => m.type === "visual-report", timeoutMs, "report");
  iframe.contentWindow.postMessage({ type: "visual-report-request" }, "*");
  return report.then((message) => message.report);
}

let exportId = 0;

// Exports the fitted slides of a showing visual: format "png" gives one PNG per slide at its exact
// pixel size, "pdf" gives one PDF with a page per slide (the LinkedIn document upload).
export async function exportVisual(iframe, { format = "png", timeoutMs = 60000 } = {}) {
  exportId += 1;
  const id = `visual-export-${exportId}`;
  const result = awaitMessage(iframe, (m) => m.type === "visual-export-result" && m.id === id, timeoutMs, "export");
  iframe.contentWindow.postMessage({ type: "visual-export", id, format }, "*");
  const message = await result;
  if (message.error) throw new Error(message.error);
  return message.blobs;
}

// What every record page of Bookkeeping shares: a forwarded invoice, a posted
// transaction and a statement line open as the same page (the way back, the
// head, the next step, the values, the document beside them). This module
// holds the parts that are the same for all three: where the record was
// opened from and how to return there, the one line it leaves behind, the
// document column, and the record's place when it cannot be shown.
import { recordLayout } from "../../core/record.js";

export const plainClick = (event) => !(event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/** Where a record page goes back to unless it was opened from somewhere else. */
export const BOOKKEEPING_ORIGIN = Object.freeze({ label: "Bookkeeping", href: "/bookkeeping" });

// Where a record was opened from. The opener leaves it here; the page moves
// it into its own history entry, so reload and Forward keep the way back,
// and the entry below is known to be the place to return to.
const ORIGIN_STATE = "recordOrigin";
let openedFrom = null;
/** Called by whatever opens a record page, just before it navigates. */
export function rememberRecordOrigin(origin) {
  openedFrom = origin ? { label: origin.label, href: origin.href } : null;
}
/** The origin the opener left, now kept in this page's history entry; null for a direct address. */
export function takeRecordOrigin(historyRef) {
  if (openedFrom && historyRef?.replaceState) historyRef.replaceState({ ...historyRef.state, [ORIGIN_STATE]: openedFrom }, "");
  openedFrom = null;
  return historyRef?.state?.[ORIGIN_STATE] || null;
}

// What the place returned to should say once: "Verified and published: …".
let leftNotice = "";
/** The one line a record left for the page it returned to, read once. */
export function takeRecordNotice() {
  const notice = leftNotice;
  leftNotice = "";
  return notice;
}

/**
 * The way back of a record page. Opened inside the app, the place it came
 * from is the history entry below, so the month, its filters and the scroll
 * position come back with it; a direct address has no such entry.
 */
export function createRecordReturn({ cameFrom, historyRef, navigateCanonicalWorkspace }) {
  const origin = cameFrom || BOOKKEEPING_ORIGIN;
  const routeOf = (href) => {
    const url = new URL(href, "http://local");
    return [url.pathname, Object.fromEntries(url.searchParams)];
  };
  return {
    origin,
    leave(notice = "") {
      leftNotice = notice;
      if (cameFrom && historyRef?.back) return historyRef.back();
      return navigateCanonicalWorkspace?.(...routeOf(origin.href));
    },
    /** Another record takes this page's place, so the way back still leads to where this began. */
    replaceWith(path) {
      rememberRecordOrigin(cameFrom);
      return navigateCanonicalWorkspace?.(path, {}, { history: "replace" });
    },
  };
}

// How far the place a record was opened from was scrolled, kept in that
// place's history entry and put back when Back returns to it.
const SCROLL_STATE = "recordOriginScroll";
export function createScrollMemory(element, historyRef) {
  // Whatever scrolls `element` (its own box or the page around it) is the
  // ancestor that is scrolled; it is found again by how far up it sits.
  const ancestor = (depth) => {
    let node = element;
    for (let step = 0; step < depth && node; step += 1) node = node.parentElement;
    return node;
  };
  return {
    keep() {
      if (!historyRef?.replaceState) return;
      for (let node = element, depth = 0; node; node = node.parentElement, depth += 1) {
        if (node.scrollTop > 0) {
          historyRef.replaceState({ ...historyRef.state, [SCROLL_STATE]: { top: node.scrollTop, depth } }, "");
          return;
        }
      }
    },
    restore() {
      const kept = historyRef?.state?.[SCROLL_STATE];
      if (!kept?.top) return;
      const { [SCROLL_STATE]: _used, ...rest } = historyRef.state;
      historyRef.replaceState(rest, "");
      const reach = () => {
        const box = ancestor(kept.depth);
        if (box) box.scrollTop = kept.top;
        return Boolean(box) && box.scrollTop >= kept.top - 1;
      };
      if (reach() || typeof globalThis.setTimeout !== "function") return;
      // What sits under the table arrives a moment later and makes the page
      // long enough: keep trying briefly, unless the person scrolls first.
      const until = Date.now() + 2000;
      let stopped = false;
      const stop = () => { stopped = true; };
      for (const name of ["wheel", "touchstart", "keydown"]) globalThis.addEventListener?.(name, stop, { once: true, passive: true });
      const again = () => {
        if (stopped || element.isConnected === false || reach() || Date.now() > until) return;
        globalThis.setTimeout(again, 50);
      };
      globalThis.setTimeout(again, 50);
    },
  };
}

/** The page's frame: one line for what just happened, then the record. */
export function mountRecordFrame(root) {
  root.innerHTML = `<p class="dk-callout bk-record-notice" aria-live="polite" data-record-status hidden></p>
    <div data-record-page></div>`;
  const status = root.querySelector("[data-record-status]");
  return {
    page: root.querySelector("[data-record-page]"),
    say(text = "", tone = "") {
      status.textContent = text;
      status.hidden = !text;
      status.className = `dk-callout${tone ? ` dk-callout--${tone}` : ""} bk-record-notice`;
      if (tone === "danger") status.setAttribute("role", "alert"); else status.removeAttribute("role");
    },
  };
}

/** The column a record's document is shown in, beside the record on a wide screen. */
export const DOCUMENT_COLUMN = '<div class="bk-document" data-record-pdf></div>';

const pdfStateMarkup = (text, retry = false) => `<div class="bk-document__state"><p role="${retry ? "alert" : "status"}">${text}</p>${
  retry ? '<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-record-pdf-retry>Retry</button>' : ""}</div>`;

/**
 * The document beside the values: read only when its column is shown.
 * `loadUrl()` answers a short-lived address of the PDF; `label` names the
 * frame. `reset()` forgets the document (another record, another file),
 * `watch(article)` follows the record's width, `show()` paints or loads.
 */
export function createDocumentColumn({ page, loadUrl, label = "Invoice PDF", escapeHtml, alive = () => true }) {
  let pdf = { state: "idle", url: "" };
  let generation = 0;
  const host = () => page.querySelector("[data-record-pdf]");
  const shown = () => {
    const column = host();
    return Boolean(column) && column.getClientRects?.().length > 0;
  };
  function paint() {
    const column = host();
    if (!column) return;
    if (pdf.state === "ready") {
      // The link is short-lived; the frame keeps the page it loaded.
      column.innerHTML = `<iframe class="bk-document__frame" title="${escapeHtml(label)}" src="${escapeHtml(pdf.url)}#toolbar=0&amp;navpanes=0&amp;view=FitH"></iframe>`;
    } else if (pdf.state === "failed") {
      column.innerHTML = pdfStateMarkup("The PDF could not be shown here. Open PDF still works.", true);
    } else {
      column.innerHTML = pdfStateMarkup("Loading the PDF…");
    }
  }
  async function show({ again = false } = {}) {
    if (!shown()) return undefined;
    if (pdf.state === "loading" || (pdf.state !== "idle" && !again)) return paint();
    const mine = ++generation;
    pdf = { state: "loading", url: "" };
    paint();
    let next;
    try {
      next = { state: "ready", url: await loadUrl() };
    } catch {
      next = { state: "failed", url: "" };
    }
    if (mine !== generation) return undefined;
    pdf = next;
    if (alive()) paint();
    return undefined;
  }
  const Observer = globalThis.ResizeObserver;
  const watcher = Observer ? new Observer(() => {
    if (!alive()) return watcher.disconnect();
    if (pdf.state === "idle") void show();
    return undefined;
  }) : null;
  return {
    show,
    reset() {
      generation += 1;
      pdf = { state: "idle", url: "" };
    },
    watch(article) {
      if (watcher && article) {
        watcher.disconnect();
        watcher.observe(article);
      }
      if (pdf.state === "idle") void show(); else paint();
    },
  };
}

/** Opens a document in a new tab from a short-lived address. */
export function openInNewTab(documentRef, url) {
  const link = documentRef.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener";
  link.click();
}

/** No record at this address, or it could not be read: said in the record's place, with the way back and Retry. */
export function recordUnavailableMarkup({ title, message, missing = false, origin = BOOKKEEPING_ORIGIN, className = "" }, escapeHtml) {
  return recordLayout.markup({
    className: `bk-record-page ${className}`.trim(),
    headHtml: recordLayout.headMarkup({ back: { label: origin.label, href: origin.href, attributes: "data-record-back" }, title }),
    mainHtml: `<p role="${missing ? "status" : "alert"}">${escapeHtml(message)}</p>
      <div><button type="button" class="dk-button dk-button--secondary" data-record-retry>Retry</button></div>`,
  });
}

import { html } from "./shared.js";

// The page frame the Plans and Metrics surfaces share: a body that loaders
// fill (a record page passes its own record-shaped loading state), a hover tooltip for chart marks, shell navigation for in-page links,
// dialog close and retry buttons, and one write-error notice per submit.

function isPlainLeftClick(event) {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function formatApiError(error, fallback) {
  if (error?.status === 404) {
    return "Not found (404).";
  }
  return error?.message || fallback;
}

export function mountPageFrame({ doc, documentList, navigateCanonicalWorkspace, reload, onClick, onSubmit, loadingHtml }) {
  documentList.replaceChildren();
  const surface = doc.createElement("section");
  surface.className = "mkt-surface";
  const body = doc.createElement("div");
  body.className = "mkt-body";
  body.setAttribute("aria-live", "polite");
  body.innerHTML = loadingHtml || html`<p class="mkt-muted">Loading…</p>`;
  const tooltip = doc.createElement("div");
  tooltip.className = "mkt-tooltip";
  tooltip.setAttribute("role", "status");
  tooltip.hidden = true;
  surface.append(body, tooltip);
  documentList.append(surface);

  surface.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[data-mkt-nav]");
    if (link && isPlainLeftClick(event)) {
      event.preventDefault();
      navigateCanonicalWorkspace(link.getAttribute("href"));
      return;
    }
    if (event.target.closest?.("[data-mkt-close-dialog]")) {
      event.target.closest("dialog")?.close?.();
      return;
    }
    if (event.target.closest?.("[data-mkt-retry]")) {
      reload();
      return;
    }
    onClick(event);
  });

  surface.addEventListener("submit", async (event) => {
    const form = event.target;
    event.preventDefault();
    if (form.dataset?.pending) return;
    if (form.dataset) form.dataset.pending = "true";
    surface.querySelector("[data-mkt-write-error]")?.remove();
    try {
      await onSubmit(form);
    } catch (error) {
      const notice = doc.createElement("div");
      notice.className = "dk-callout dk-callout--warning";
      notice.setAttribute("role", "alert");
      notice.setAttribute("data-mkt-write-error", "");
      notice.textContent = formatApiError(error, "Could not save. Please retry.");
      (form.closest?.("dialog") || body).append(notice);
    } finally {
      if (form.dataset) delete form.dataset.pending;
    }
  });

  surface.addEventListener("pointerover", (event) => {
    const mark = event.target.closest?.("[data-mkt-hover]");
    if (!mark) return;
    tooltip.textContent = mark.getAttribute("data-mkt-hover");
    tooltip.hidden = false;
  });

  surface.addEventListener("pointermove", (event) => {
    if (tooltip.hidden) return;
    const box = surface.getBoundingClientRect();
    tooltip.style.left = `${Math.min(event.clientX - box.left + 12, box.width - 240)}px`;
    tooltip.style.top = `${event.clientY - box.top + 12}px`;
  });

  surface.addEventListener("pointerout", (event) => {
    if (
      event.target.closest?.("[data-mkt-hover]") &&
      !event.relatedTarget?.closest?.("[data-mkt-hover]")
    ) {
      tooltip.hidden = true;
    }
  });

  return { surface, body };
}

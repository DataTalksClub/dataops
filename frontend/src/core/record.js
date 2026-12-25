// The shared record detail layout: dakit's record pattern
// (frontend/src/dakit/record.js, dakit docs/record-detail.md). Every screen
// that shows one record builds its head, next step, facts and disclosures
// through this module, so the order and the action rules stay the same
// everywhere: one primary, at most two secondary buttons, destructive
// actions in the More menu, the next step and each fact said once.
import "../dakit/record.js";
import { opensInNewTab } from "./links.js";

export const recordLayout = globalThis.dakitRecord;

/** A link shown by its name, never by its URL or route. */
export function namedLink(label, href, { newTab = true } = {}) {
  const link = document.createElement("a");
  link.href = href;
  link.textContent = label;
  if (newTab) opensInNewTab(link);
  return link;
}

/** Copies `value` and says so on the button; the URL itself stays out of sight. */
export function copyButton(label, value) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dk-button dk-button--secondary dk-button--sm";
  button.textContent = label;
  button.addEventListener("click", async () => {
    try {
      await globalThis.navigator?.clipboard?.writeText(value);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy failed";
    }
  });
  return button;
}

/** True when the window has room for a record's second column. */
export function hasRoomForAside() {
  return globalThis.matchMedia?.("(min-width: 1140px)")?.matches === true;
}

/**
 * Per-record memory of which disclosures a person opened or closed, so a
 * rerender keeps their choice. `fallback` decides a section never touched.
 */
export function createDisclosureMemory() {
  const choices = new Map();
  return {
    isOpen(recordId, key, fallback = false) {
      const chosen = choices.get(recordId)?.get(key);
      return chosen === undefined ? fallback : chosen;
    },
    set(recordId, key, open) {
      if (!choices.has(recordId)) choices.set(recordId, new Map());
      choices.get(recordId).set(key, open);
    },
  };
}

/**
 * A click on a table row's own surface opens what the row's opener opens.
 * A click on one of the row's controls, or one that ends a text selection,
 * is left alone.
 */
export function openFromRow(event, openerSelector) {
  if (event.defaultPrevented || event.button > 0) return;
  if (event.target.closest("a, button, input, select, textarea, label, summary")) return;
  if (String(globalThis.getSelection?.() || "")) return;
  event.target.closest("tr")?.querySelector(openerSelector)?.click();
}

/**
 * A record-shaped loading state: where the head, the next step and the
 * first lines will land. One of these per open, in the record's container.
 */
export function recordSkeletonMarkup(label = "Loading") {
  return `<div class="dk-record record-skeleton" role="status" aria-label="${label}">
    <span class="dk-skeleton record-skeleton__title"></span>
    <span class="dk-skeleton record-skeleton__state"></span>
    <span class="dk-skeleton record-skeleton__next"></span>
    <span class="dk-skeleton"></span>
    <span class="dk-skeleton record-skeleton__short"></span>
  </div>`;
}

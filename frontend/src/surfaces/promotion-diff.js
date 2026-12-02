/**
 * Word diff and review-feed sections (stub; workstream D fills it in).
 *
 * diffWords(before, after) → [{ op: "same" | "add" | "del", text }]
 * reviewSections(plan, { channel }) → { revised, fresh, waiting }
 */

export function diffWords(_before, _after) {
  return [];
}

export function reviewSections(_plan, _options = {}) {
  return { revised: [], fresh: [], waiting: [] };
}

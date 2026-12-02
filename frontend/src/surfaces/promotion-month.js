/**
 * Content queue month navigator (stub; workstream C fills it in).
 *
 * buildMonth(plan, "YYYY-MM", { channel })
 *   → { weeks: [[{ date, inMonth, isToday, posts, milestones, more }]] }
 *   Pure: Monday-start grid; "today" comes from plan.window.today (Berlin).
 *
 * createMonthView(documentRef, { month, onSelectDay, onSelectUnit, onMonthChange })
 *   → HTMLElement
 */

export function buildMonth(_plan, _month, _options = {}) {
  return { weeks: [] };
}

export function createMonthView(_documentRef, _options = {}) {
  throw new Error("createMonthView is not implemented");
}

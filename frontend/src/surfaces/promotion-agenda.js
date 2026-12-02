/**
 * Content queue agenda (stub; workstream B fills it in).
 *
 * buildAgenda(plan, { channel, showNotNeeded, gapsOnly, includePast })
 *   → { days: [{ date, label, weekStart, milestones, posts, hiddenCount }], undated }
 *   Pure: groups the plan's posts by day from today, with campaigns as
 *   milestones.
 *
 * createAgendaView(documentRef, { agenda, expanded, renderUnitCard, renderCampaignBody, onToggle })
 *   → HTMLElement
 */

export function buildAgenda(_plan, _options = {}) {
  return { days: [], undated: [] };
}

export function createAgendaView(_documentRef, _options = {}) {
  throw new Error("createAgendaView is not implemented");
}

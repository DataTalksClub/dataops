// Recalculate the slop score through the Contabo scorer (phase 2, Hub a33bfa18).
// The post stays in focus; a down scorer shows "Score unavailable" inline and
// keeps the stored score, never a crash toast.
export function createSlopRecalculate({ ui, post, unitPath, load, paint, toast }) {
  return async function recalculate(unit) {
    ui.slop ||= {};
    ui.slop[unit.id] = { status: "scoring" };
    paint();
    try {
      await post(unitPath(unit, "/slop-recalculate"), { version: unit.version });
      delete ui.slop[unit.id];
      await load();
      paint();
    } catch (caught) {
      if (caught?.code === "slop_scorer_unavailable") ui.slop[unit.id] = { status: "unavailable" };
      else if (caught?.code === "non_english") ui.slop[unit.id] = { status: "non-english" };
      else {
        delete ui.slop[unit.id];
        toast(`Could not recalculate the slop score for “${unit.title}”: ${caught?.message || "request failed"}`);
      }
      paint();
    }
  };
}

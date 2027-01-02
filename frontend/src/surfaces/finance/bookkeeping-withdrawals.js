// Codes for the owner's own accounts. Which transfer goes to which account
// is stored data (reconcile config); only public bank names live here.
export const WITHDRAWAL_DESTINATIONS = Object.freeze([
  ["n26", "N26"],
  ["revolut", "Revolut"],
  ["sparkasse", "Sparkasse"],
]);
const DESTINATION_LABELS = new Map(WITHDRAWAL_DESTINATIONS);
export const destinationLabel = (code) => DESTINATION_LABELS.get(String(code || "")) || String(code || "");

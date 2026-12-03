/**
 * One announcement, several destinations. Mira writes the Slack post, the
 * email and the Telegram message of one announcement as separate units (same
 * campaign, same day, near-identical text, different channels); the Content
 * queue shows them as one item with a tab per destination, like LinkedIn + X.
 *
 *   bundleSiblings(items) -> items, each { unit, occasion, siblings }
 *     `items` are queue rows ({ unit, occasion }) in display order. Units on
 *     broadcast channels (Slack, Telegram, the email channels, YouTube
 *     Community) with the same occasion and planned date, one per channel,
 *     whose text is similar (or which share a non-empty origin.ref) become
 *     one row led by its first unit; `siblings` lists every unit of the row
 *     in destination order (Slack, email, Telegram, YouTube). A row that
 *     bundles nothing has `siblings: [unit]`.
 *   destinationParts(units) -> [{ text, warn?, sep? }] for the "what it is"
 *     line: "Slack · #course-mediagen + Email · MediaGen cohort 1 + Telegram
 *     · chat not set".
 *   siblingLogo(unit) -> the platformLogo kind for its tab: 'chat' (Slack),
 *     'telegram', 'mail', …
 */
import { mailShortLabel, platformsFor, unitTarget } from "./promotion-preview.js";

const ORDER = ["dtc-slack", "email", "maven-broadcast", "dtc-newsletter", "aishl-newsletter", "alexey-substack", "telegram", "youtube-community"];
const BROADCAST = new Set(ORDER);
/** Share of the shorter text's words the other must contain to count as the same announcement. */
const SIMILAR = 0.6;

function words(body) {
  const text = String(body ?? "")
    .toLowerCase()
    .replace(/^subject:.*$/m, " ")
    .replace(/https?:\/\/\S+/g, " ");
  return new Set(text.match(/[\p{L}\p{N}]+/gu) || []);
}

export function similarCopy(a, b) {
  const ref = String(a?.origin?.ref ?? "").trim();
  if (ref && ref === String(b?.origin?.ref ?? "").trim()) return true;
  const left = words(a?.body);
  const right = words(b?.body);
  if (!left.size || !right.size) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.min(left.size, right.size) >= SIMILAR;
}

export function bundleSiblings(items) {
  const rows = [];
  const open = [];
  for (const item of items) {
    const { unit } = item;
    if (BROADCAST.has(unit.channel)) {
      const home = open.find((row) =>
        row.unit.occasionKey === unit.occasionKey
        && row.unit.plannedDate === unit.plannedDate
        && !row.siblings.some((sibling) => sibling.channel === unit.channel)
        && similarCopy(row.unit, unit));
      if (home) {
        home.siblings.push(unit);
        continue;
      }
    }
    const row = { ...item, siblings: [unit] };
    rows.push(row);
    if (BROADCAST.has(unit.channel)) open.push(row);
  }
  for (const row of rows) {
    if (row.siblings.length < 2) continue;
    row.siblings.sort((a, b) => ORDER.indexOf(a.channel) - ORDER.indexOf(b.channel));
    row.unit = row.siblings[0];
  }
  return rows;
}

export function siblingLogo(unit) {
  return unit?.channel === "telegram" ? "telegram" : platformsFor(unit)[0][0];
}

function destinationName(unit) {
  const [kind, label] = platformsFor(unit)[0];
  return kind === "mail" ? (mailShortLabel(unit) === "Email" ? "Email" : `Email · ${mailShortLabel(unit)}`) : label;
}

export function destinationParts(units) {
  const parts = [];
  units.forEach((unit, index) => {
    parts.push({ text: destinationName(unit), ...(index ? { sep: " + " } : {}) });
    const target = unitTarget(unit);
    if (target) parts.push({ text: target.text, warn: target.missing });
  });
  return parts;
}

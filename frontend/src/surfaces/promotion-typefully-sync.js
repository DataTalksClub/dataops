// Typefully sync on the Content queue, owners only.
//
// Freshness, conflicts, failures and unassigned counts are read from
// `plan.typefullySync` via `syncState(...)` so page load never triggers a
// mutating POST. Clicking the header button runs POST /api/promotion/typefully/sync
// on demand and opens the reconciliation modal.
//
// The backend links every confident draft/post pair on its own (same set and
// platform, nearly the same copy, compatible date) and returns the drafts it
// could not settle. Clicking asks about the open drafts one at a time
// ("3 of 12", every count is in drafts): the Typefully draft on the left, the
// best guess on the right with the differences marked, and three answers with keys:
//   L  Same post: link            POST /typefully/link
//   P  Different post: pick another (type-ahead over the set's unlinked posts)
//   I  Not in DataOps: ignore      PUT /typefully/ignored/{set}/{draft} (remembered)
// Drafts with no likely post (most are old ideas written straight in
// Typefully) are asked about once, together: "Ignore all 53" (I) or go
// through them one by one (O). A draft with the same text as a post that is
// already linked is shown as a leftover copy.
// Nothing here publishes, moves or edits anything in Typefully.
import { el, shortDate } from "./promotion-unit-card.js";
import { platformLogo, platformsFor, postSections } from "./promotion-preview.js";
import { diffWords } from "./promotion-diff.js";

export const SYNC_SENTENCE =
  "Sync connects Typefully drafts to posts here so schedules and status stay in step. It never publishes or edits anything in Typefully.";
const SET_LABELS = { 188312: "Alexey's Typefully", 182343: "DataTalks.Club Typefully" };
const PLATFORM_KIND = { linkedin: "li", x: "x" };
const PICKER_LIMIT = 8;
const STRONG_GUESS = 0.35;
const BUTTON_CLASS = "dk-button dk-button--secondary dk-button--sm promo-tfs-button";

/** The first line of a post's copy, without a platform heading ("LinkedIn", "X thread 1"). */
function firstLine(body) {
  const sections = postSections(body || "");
  return (sections.li || sections.x[0] || "").split("\n").map((line) => line.trim()).find(Boolean) || "";
}

const campaignOf = (unit) => (unit.occasionTitle && unit.occasionTitle !== unit.occasionKey ? unit.occasionTitle : "No campaign");

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const berlinClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** A Typefully schedule (ISO) as Berlin day and time: { date: "2026-12-08", time: "15:00" }. */
export function berlinSchedule(iso) {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  const [date, time] = berlinClock.format(new Date(iso)).split(" ");
  return { date, time };
}

const whenText = (date, time) => (date ? `${shortDate(date)}${time ? `, ${time}` : ""}` : "Not scheduled");

const dayGap = (a, b) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/**
 * The two texts to compare: the draft's copy and the post's copy for the same
 * platform (LinkedIn first), so a post that carries both variants is compared
 * like with like.
 */
export function comparableTexts(draft, unit) {
  const posts = draft.posts || {};
  const sections = unit ? postSections(unit.body || "") : null;
  for (const platform of ["linkedin", "x"]) {
    if (!posts[platform]?.length) continue;
    const draftText = posts[platform].join("\n\n");
    if (!sections) return { platform, draftText, unitText: "" };
    return { platform, draftText, unitText: platform === "x" ? sections.x.join("\n\n") : sections.li };
  }
  const draftText = Object.values(posts).flat().join("\n\n");
  return { platform: null, draftText, unitText: unit?.body || "" };
}

function likeness(score) {
  if (score == null) return "";
  if (score >= 0.9) return "Same text";
  if (score >= 0.5) return "Mostly the same text, differences marked";
  return "Different wording, check it is the same post";
}

export function createTypefullySync({ documentRef, api, onLinked }) {
  let result = null;
  let planSync = null;
  let error = "";
  let running = false;
  // The review step: the open drafts in order, where we are, and what was answered here.
  let queue = [];
  let index = 0;
  const answered = new Map(); // key -> { kind: "linked" | "ignored", unitId? }
  const taken = new Set(); // unit ids linked during this visit
  let picking = false;
  let pickQuery = "";
  let pickActive = 0;
  let busy = false;
  let actionError = "";
  let lastIgnored = null; // the drafts the last ignore covered, for Undo
  let pickerInput = null;
  let linkedHere = 0;
  // Focus survives a re-render: the control with the same key, else the step's primary answer.
  let focusKey = null;
  let nextFocus = null; // set when a step decides where focus goes (Back returns to P)
  let focusables = new Map();

  const keyOf = (draft) => `${draft.socialSetId}:${draft.draftId}`;
  const unitsById = () => new Map((result?.units || []).map((unit) => [unit.unitId, unit]));
  const open = () => queue.filter((draft) => !answered.has(keyOf(draft)));
  /** How many drafts a step stands for: the group question covers all of its drafts. */
  const size = (entry) => (entry.bulk ? entry.drafts.length : 1);

  const button = el(documentRef, "button", BUTTON_CLASS);
  button.type = "button";
  button.hidden = true;
  button.dataset.promoSync = "";

  const dialog = el(documentRef, "dialog", "dk-dialog promo-tfs");
  dialog.dataset.promoSyncDialog = "";
  dialog.setAttribute("aria-labelledby", "promo-tfs-title");
  dialog.addEventListener("close", () => {
    picking = false;
    if (linkedHere) void onLinked();
    linkedHere = 0;
    paintButton();
  });
  // Keys are read on the document (capture) while the dialog is open: focus can
  // fall to the body when a step re-renders, and the queue behind the dialog
  // must not see them (A would approve a post the person cannot see).
  documentRef.addEventListener?.("keydown", (event) => {
    if (!dialog.open) return;
    event.stopPropagation?.();
    onKey(event);
  }, true);

  const status = el(documentRef, "p", "dk-visually-hidden");
  status.setAttribute("role", "status");

  /** Open drafts, counted one by one (the group question counts as its drafts). */
  function toReview() {
    return open().reduce((sum, entry) => sum + size(entry), 0);
  }

  function formatSyncTooltip(iso) {
    const when = berlinSchedule(iso);
    if (!when) return SYNC_SENTENCE;
    return `Last synced ${whenText(when.date, when.time)} (Europe/Berlin). ${SYNC_SENTENCE}`;
  }

  function paintButton() {
    button.replaceChildren();
    button.removeAttribute("aria-busy");
    button.className = BUTTON_CLASS;
    if (running && !result) {
      button.textContent = "Sync Typefully…";
      button.setAttribute("aria-busy", "true");
      button.title = "Checking Typefully drafts";
      return;
    }
    if (error && !result) {
      const dot = el(documentRef, "span", "dk-dot dk-dot--danger");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot, el(documentRef, "span", "", "Sync Typefully · try again"));
      button.className = `${BUTTON_CLASS} promo-tfs-button--todo`;
      button.title = error;
      return;
    }
    const count = toReview();
    if (count) {
      const dot = el(documentRef, "span", "dk-dot dk-dot--warning");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot, el(documentRef, "span", "", `Sync Typefully · ${count} to match`));
      button.className = `${BUTTON_CLASS} promo-tfs-button--todo`;
      button.title = "Typefully drafts that need a quick answer";
      return;
    }
    if (planSync?.hasFailures) {
      const dot = el(documentRef, "span", "dk-dot dk-dot--danger");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot, el(documentRef, "span", "", "Typefully · sync error"));
      button.className = `${BUTTON_CLASS} promo-tfs-button--todo`;
      button.title = planSync.lastError || "Last Typefully sync failed";
      return;
    }
    if ((planSync?.conflictCount || 0) > 0) {
      const dot = el(documentRef, "span", "dk-dot dk-dot--warning");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot, el(documentRef, "span", "", `Typefully · ${plural(planSync.conflictCount, "conflict")}`));
      button.className = `${BUTTON_CLASS} promo-tfs-button--todo`;
      button.title = "Typefully sync conflicts need resolution";
      return;
    }
    if ((planSync?.unassignedCount || 0) > 0) {
      const dot = el(documentRef, "span", "dk-dot dk-dot--info");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot, el(documentRef, "span", "", `Typefully · ${planSync.unassignedCount} unassigned`));
      button.className = `${BUTTON_CLASS} promo-tfs-button--todo`;
      button.title = "Imported Typefully drafts need a campaign";
      return;
    }
    if (planSync?.lastSuccessAt) {
      button.textContent = "Typefully · synced";
      button.title = formatSyncTooltip(planSync.lastSuccessAt);
      return;
    }
    if (result) {
      button.textContent = "Typefully · synced";
      button.title = SYNC_SENTENCE;
      return;
    }
    button.textContent = "Sync Typefully";
    button.title = SYNC_SENTENCE;
  }

  function startReview() {
    const units = unitsById();
    const review = (result?.drafts || []).filter((draft) => draft.state === "review");
    const byGuess = (a, b) =>
      (b.score || 0) - (a.score || 0) ||
      String(a.scheduledAt || "9999").localeCompare(String(b.scheduledAt || "9999")) ||
      a.draftId.localeCompare(b.draftId);
    // The drafts with no likely post first, as one question (one key settles most of them), then each guess.
    const guessed = review.filter((draft) => draft.unitId && units.get(draft.unitId)).sort(byGuess);
    const rest = review.filter((draft) => !(draft.unitId && units.get(draft.unitId))).sort(byGuess);
    queue = rest.length > 1 ? [{ bulk: true, socialSetId: "bulk", draftId: "all", drafts: rest }, ...guessed] : [...guessed, ...rest];
    answered.clear();
    taken.clear();
    index = 0;
    picking = false;
  }

  /** Run the sync: links confident pairs (POST) and refreshes the questions. */
  async function run({ openAfter = false } = {}) {
    if (running) return;
    running = true;
    error = "";
    paintButton();
    if (dialog.open) render();
    try {
      result = await api("/typefully/sync", { method: "POST", body: JSON.stringify({}) });
      startReview();
      if (result?.counts?.autoLinked) void onLinked();
    } catch (caught) {
      error = caught?.message || "Typefully sync failed";
    } finally {
      running = false;
    }
    paintButton();
    if (openAfter || dialog.open) show();
  }

  function show() {
    render();
    if (!dialog.open) {
      dialog.showModal?.();
      dialog.open = true;
    }
  }

  function current() {
    const list = open();
    if (!list.length) return null;
    index = Math.min(index, list.length - 1);
    return list[index];
  }

  function advance() {
    picking = false;
    pickQuery = "";
    actionError = "";
    const list = open();
    if (index >= list.length) index = Math.max(0, list.length - 1);
    render();
    paintButton();
  }

  async function link(draft, unitId) {
    if (busy || !unitId) return;
    busy = true;
    actionError = "";
    render();
    try {
      const response = await api("/typefully/link", {
        method: "POST",
        body: JSON.stringify({ unitId, draftId: draft.draftId, socialSetId: draft.socialSetId }),
      });
      answered.set(keyOf(draft), { kind: "linked", unitId });
      taken.add(unitId);
      linkedHere += 1;
      lastIgnored = null;
      status.textContent = `Linked to “${response?.unit?.title || unitsById().get(unitId)?.title || unitId}”`;
    } catch (caught) {
      actionError = caught?.message || "Could not link";
    } finally {
      busy = false;
    }
    advance();
  }

  const ignoredPath = (draft) => `/typefully/ignored/${encodeURIComponent(draft.socialSetId)}/${encodeURIComponent(draft.draftId)}`;

  /** Send one call per draft, a few at a time. */
  async function each(drafts, call) {
    for (let start = 0; start < drafts.length; start += 6) {
      await Promise.all(drafts.slice(start, start + 6).map(call));
    }
  }

  async function ignore(entry) {
    if (busy) return;
    busy = true;
    actionError = "";
    render();
    const drafts = entry.bulk ? entry.drafts : [entry];
    try {
      await each(drafts, async (draft) => {
        await api(ignoredPath(draft), { method: "PUT" });
        answered.set(keyOf(draft), { kind: "ignored" });
      });
      if (entry.bulk) answered.set(keyOf(entry), { kind: "group" });
      lastIgnored = entry;
      status.textContent = drafts.length === 1
        ? "Ignored. Sync will not ask about this draft again."
        : `Ignored ${drafts.length} drafts. Sync will not ask about them again.`;
    } catch (caught) {
      actionError = caught?.message || "Could not ignore";
    } finally {
      busy = false;
    }
    advance();
  }

  async function undoIgnore() {
    const entry = lastIgnored;
    if (!entry || busy) return;
    busy = true;
    try {
      await each(entry.bulk ? entry.drafts : [entry], async (draft) => {
        await api(ignoredPath(draft), { method: "DELETE" });
        answered.delete(keyOf(draft));
      });
      answered.delete(keyOf(entry));
      lastIgnored = null;
      index = Math.max(0, open().findIndex((item) => keyOf(item) === keyOf(entry)));
      status.textContent = "Back in the list";
    } catch (caught) {
      actionError = caught?.message || "Could not undo";
    } finally {
      busy = false;
    }
    advance();
  }

  function expandGroup(entry) {
    if (busy) return;
    const at = queue.indexOf(entry);
    queue.splice(at, 1, ...entry.drafts);
    index = Math.max(0, open().findIndex((item) => item === entry.drafts[0]));
    render();
    paintButton();
  }

  /** Unlinked posts on the draft's set, best guesses first, filtered by the type-ahead. */
  function pickOptions(draft) {
    const ranked = [draft.unitId, ...(draft.alternatives || []).map((item) => item.unitId)].filter(Boolean);
    const words = pickQuery.toLowerCase().split(/\s+/).filter(Boolean);
    return (result?.units || [])
      .filter((unit) => unit.linkable && unit.socialSetId === draft.socialSetId && !taken.has(unit.unitId))
      .filter((unit) => {
        const hay = `${unit.title} ${unit.occasionTitle || ""} ${unit.channel} ${unit.plannedDate} ${unit.body || ""}`.toLowerCase();
        return words.every((word) => hay.includes(word));
      })
      .sort((a, b) => {
        const ra = ranked.indexOf(a.unitId);
        const rb = ranked.indexOf(b.unitId);
        return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb) || a.plannedDate.localeCompare(b.plannedDate) || a.title.localeCompare(b.title);
      });
  }

  function onKey(event) {
    const draft = current();
    if (!draft || busy || event.metaKey || event.ctrlKey || event.altKey) return;
    if (picking) {
      const options = pickOptions(draft).slice(0, PICKER_LIMIT);
      if (event.key === "Escape") {
        event.preventDefault();
        closePicker();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        pickActive = Math.max(0, Math.min(options.length - 1, pickActive + (event.key === "ArrowDown" ? 1 : -1)));
        render();
      } else if (event.key === "Enter" && options[pickActive]) {
        event.preventDefault();
        void link(draft, options[pickActive].unitId);
      }
      return;
    }
    const tag = String(event.target?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    const key = String(event.key || "").toLowerCase();
    if (draft.bulk && key === "o") {
      event.preventDefault();
      expandGroup(draft);
    } else if (draft.bulk && (key === "l" || key === "p")) {
      // Nothing to link in the group question.
    } else if (key === "l" && draft.unitId && !taken.has(draft.unitId)) {
      event.preventDefault();
      void link(draft, draft.unitId);
    } else if (key === "p") {
      event.preventDefault();
      openPicker();
    } else if (key === "i") {
      event.preventDefault();
      void ignore(draft);
    } else if (key === "arrowright" || key === "j") {
      event.preventDefault();
      step(1);
    } else if (key === "arrowleft" || key === "k") {
      event.preventDefault();
      step(-1);
    }
  }

  function step(delta) {
    const list = open();
    if (!list.length) return;
    index = (index + delta + list.length) % list.length;
    picking = false;
    actionError = "";
    render();
  }

  function openPicker() {
    if (busy) return;
    picking = true;
    pickQuery = "";
    pickActive = 0;
    render();
  }

  function closePicker() {
    picking = false;
    nextFocus = "p";
    render();
  }

  // ---------- rendering ----------

  function kbd(text) {
    return el(documentRef, "kbd", "dk-kbd", text);
  }

  function action(label, key, tone, onClick, { disabled = false } = {}) {
    const node = el(documentRef, "button", `dk-button dk-button--${tone} promo-tfs-action`);
    node.type = "button";
    node.dataset.action = key.toLowerCase();
    node.disabled = disabled;
    if (busy) node.setAttribute("aria-busy", "true");
    node.append(el(documentRef, "span", "promo-tfs-action__label", label), kbd(key));
    node.setAttribute("aria-keyshortcuts", key);
    node.addEventListener("click", onClick);
    return focusable(node, key.toLowerCase());
  }

  /** Register a control so focus can come back to it after the next render. */
  function focusable(node, key) {
    node.dataset.focus = key;
    focusables.set(key, node);
    return node;
  }

  function marks(kind) {
    const row = el(documentRef, "span", "promo-tfs-marks");
    for (const name of kind) row.append(platformLogo(documentRef, name, { small: true }));
    return row;
  }

  function diffText(parts, keep, className) {
    const node = el(documentRef, "div", `promo-tfs-text ${className}`);
    for (const part of parts) {
      if (part.op === "same") node.append(documentRef.createTextNode ? documentRef.createTextNode(part.text) : el(documentRef, "span", "", part.text));
      else if (part.op === keep) node.append(el(documentRef, keep === "del" ? "del" : "ins", "", part.text));
    }
    return node;
  }

  function draftSide(draft, parts) {
    const side = el(documentRef, "section", "promo-tfs-side promo-tfs-side--draft");
    side.setAttribute("aria-label", "Typefully draft");
    const when = berlinSchedule(draft.scheduledAt);
    const kinds = Object.keys(draft.posts || {}).map((name) => PLATFORM_KIND[name]).filter(Boolean);
    const head = el(documentRef, "div", "promo-tfs-side__head");
    head.append(
      el(documentRef, "span", "promo-tfs-side__label", "In Typefully"),
      el(documentRef, "span", "promo-tfs-side__meta", SET_LABELS[draft.socialSetId] || `Set ${draft.socialSetId}`),
    );
    const meta = el(documentRef, "div", "promo-tfs-side__row");
    meta.append(marks(kinds), el(documentRef, "span", "dk-mono promo-tfs-when", when ? whenText(when.date, when.time) : "Not scheduled"));
    side.append(head, meta);
    // Typefully draft titles are long working labels ("Course: … · Reminder: … · url"): a quiet line.
    if (draft.title) side.append(el(documentRef, "p", "promo-tfs-side__note", draft.title));
    side.append(parts ? diffText(parts, "del", "promo-tfs-text--draft") : el(documentRef, "div", "promo-tfs-text", comparableTexts(draft, null).draftText || "(empty draft)"));
    return side;
  }

  function unitSide(draft, unit, parts) {
    const side = el(documentRef, "section", "promo-tfs-side promo-tfs-side--unit");
    side.setAttribute("aria-label", "Best match in DataOps");
    const head = el(documentRef, "div", "promo-tfs-side__head");
    head.append(el(documentRef, "span", "promo-tfs-side__label", "Best match here"));
    const twin = draft.duplicateOf ? unitsById().get(draft.duplicateOf) : null;
    if (!unit && twin) {
      side.append(head);
      const empty = el(documentRef, "div", "dk-empty dk-empty--compact promo-tfs-none");
      empty.append(
        el(documentRef, "p", "dk-empty__title", "A leftover copy"),
        el(
          documentRef,
          "p",
          "dk-empty__desc",
          `It has the same text as “${twin.title}” (${whenText(twin.plannedDate, twin.plannedTime)}), which another Typefully draft is already linked to.`,
        ),
      );
      side.append(empty);
      return side;
    }
    if (!unit) {
      side.append(head);
      const empty = el(documentRef, "div", "dk-empty dk-empty--compact promo-tfs-none");
      empty.append(
        el(documentRef, "p", "dk-empty__title", "No likely post here"),
        el(documentRef, "p", "dk-empty__desc", "Pick one if it exists under other words, or ignore the draft."),
      );
      side.append(empty);
      return side;
    }
    head.append(el(documentRef, "span", "promo-tfs-side__meta", campaignOf(unit)));
    const meta = el(documentRef, "div", "promo-tfs-side__row");
    const when = el(documentRef, "span", "dk-mono promo-tfs-when", whenText(unit.plannedDate, unit.plannedTime));
    const schedule = berlinSchedule(draft.scheduledAt);
    if (schedule && unit.plannedDate && schedule.date !== unit.plannedDate) {
      when.className += " promo-tfs-when--off";
      when.textContent += ` · ${plural(dayGap(schedule.date, unit.plannedDate), "day")} apart`;
    }
    meta.append(marks(platformsFor(unit).map(([kind]) => kind)), when);
    side.append(head, meta, el(documentRef, "p", "promo-tfs-side__title", unit.title));
    side.append(diffText(parts, "add", "promo-tfs-text--unit"));
    const hint = likeness(draft.unitId === unit.unitId ? draft.score : null);
    if (hint) side.append(el(documentRef, "p", "promo-tfs-likeness", hint));
    return side;
  }

  function picker(draft) {
    const side = el(documentRef, "section", "promo-tfs-side promo-tfs-picker");
    side.setAttribute("aria-label", "Pick the post");
    const head = el(documentRef, "div", "promo-tfs-side__head");
    // Back sits in the head so it stays in reach above a long list (Escape does the same).
    const back = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm promo-tfs-picker__back", "Back");
    back.type = "button";
    back.addEventListener("click", () => closePicker());
    head.append(el(documentRef, "span", "promo-tfs-side__label", "Which post is it?"), focusable(back, "back"));
    const input = el(documentRef, "input", "dk-input");
    input.type = "search";
    input.value = pickQuery;
    input.placeholder = "Type a few words of the title or campaign";
    input.setAttribute("aria-label", "Find a post");
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-controls", "promo-tfs-options");
    pickerInput = input;
    input.addEventListener("input", () => {
      pickQuery = input.value;
      pickActive = 0;
      renderOptions();
    });
    const list = el(documentRef, "div", "promo-tfs-options");
    list.id = "promo-tfs-options";
    list.setAttribute("role", "listbox");
    const renderOptions = () => {
      const all = pickOptions(draft);
      const options = all.slice(0, PICKER_LIMIT);
      list.replaceChildren();
      options.forEach((unit, i) => {
        const row = el(documentRef, "button", "promo-tfs-option");
        row.type = "button";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i === pickActive));
        row.dataset.unitId = unit.unitId;
        const text = el(documentRef, "span", "promo-tfs-option__text");
        // Many posts share a title ("Post: Product Shipping with AI, Cohort 1"): lead with the copy.
        const opening = firstLine(unit.body);
        text.append(
          el(documentRef, "span", "promo-tfs-option__title", opening || unit.title),
          el(documentRef, "span", "promo-tfs-option__meta", opening ? unit.title : campaignOf(unit)),
        );
        row.append(marks(platformsFor(unit).map(([kind]) => kind)), text, el(documentRef, "span", "dk-mono promo-tfs-option__when", whenText(unit.plannedDate, unit.plannedTime)));
        row.addEventListener("click", () => void link(draft, unit.unitId));
        list.append(row);
      });
      if (!options.length) list.append(el(documentRef, "p", "dk-hint promo-tfs-options__empty", pickQuery ? "No unlinked post matches." : "No unlinked post on this account."));
      else if (all.length > options.length) list.append(el(documentRef, "p", "dk-hint promo-tfs-options__more", `${all.length - options.length} more, keep typing`));
    };
    renderOptions();
    side.append(head, input, list);
    return side;
  }

  function summaryLine() {
    const counts = result?.counts || {};
    const bits = [];
    if (counts.autoLinked) bits.push(`Linked ${plural(counts.autoLinked, "draft")} automatically.`);
    const left = toReview();
    const done = [...answered.values()].filter((item) => item.kind !== "group").length;
    if (left) bits.push(`${left === 1 ? "One draft needs" : `${left} drafts need`} you${done ? ` (${done} answered)` : ""}.`);
    return bits.join(" ");
  }

  function renderBar(body) {
    const list = open();
    const bar = el(documentRef, "div", "promo-tfs-bar");
    const line = el(documentRef, "p", "promo-tfs-summary", summaryLine());
    const nav = el(documentRef, "div", "promo-tfs-nav");
    const prev = el(documentRef, "button", "dk-icon-button dk-icon-button--sm", "‹");
    prev.type = "button";
    prev.setAttribute("aria-label", "Previous draft (K)");
    prev.title = "Previous (K)";
    prev.disabled = list.length < 2;
    prev.addEventListener("click", () => step(-1));
    focusable(prev, "prev");
    const next = el(documentRef, "button", "dk-icon-button dk-icon-button--sm", "›");
    next.type = "button";
    next.setAttribute("aria-label", "Skip for now (J)");
    next.title = "Skip for now (J)";
    next.disabled = list.length < 2;
    next.addEventListener("click", () => step(1));
    focusable(next, "next");
    const first = list.slice(0, index).reduce((sum, entry) => sum + size(entry), 1);
    const last = first + size(list[index]) - 1;
    const position = el(documentRef, "span", "dk-mono promo-tfs-position", `${first === last ? first : `${first}–${last}`} of ${toReview()}`);
    position.dataset.position = "";
    nav.append(prev, position, next);
    bar.append(line, nav);
    body.append(bar);
  }

  function renderGroup(body, entry) {
    renderBar(body);
    const group = el(documentRef, "section", "promo-tfs-group");
    group.setAttribute("aria-label", "Drafts with no matching post");
    group.append(
      el(documentRef, "h3", "promo-tfs-group__title", `${entry.drafts.length} drafts have no matching post here`),
      el(
        documentRef,
        "p",
        "promo-tfs-group__desc",
        "No post in DataOps has similar text. Usually these are old ideas or posts written straight in Typefully. Ignore them once and sync stops asking.",
      ),
    );
    const list = el(documentRef, "ul", "promo-tfs-group__list");
    for (const draft of entry.drafts) {
      const item = el(documentRef, "li", "promo-tfs-group__item");
      item.append(
        el(documentRef, "span", "promo-tfs-group__text", draftLine(draft)),
        el(documentRef, "span", "promo-tfs-group__meta", draft.duplicateOf ? "leftover copy" : SET_LABELS[draft.socialSetId] || `Set ${draft.socialSetId}`),
      );
      list.append(item);
    }
    group.append(list);
    body.append(group);
  }

  function renderReview(body, draft) {
    const units = unitsById();
    const guess = draft.unitId && !taken.has(draft.unitId) ? units.get(draft.unitId) : null;
    const { draftText, unitText } = comparableTexts(draft, guess);
    const parts = guess ? diffWords(draftText, unitText) : null;
    renderBar(body);

    const pair = el(documentRef, "div", "promo-tfs-pair");
    pair.append(draftSide(draft, parts), picking ? picker(draft) : unitSide(draft, guess, parts));
    body.append(pair);
    if (actionError) {
      const alert = el(documentRef, "div", "dk-callout dk-callout--danger", actionError);
      alert.setAttribute("role", "alert");
      body.append(alert);
    }
  }

  function renderDone(body) {
    const counts = result?.counts || {};
    const linked = [...answered.values()].filter((item) => item.kind === "linked").length;
    const ignored = [...answered.values()].filter((item) => item.kind === "ignored").length;
    const empty = el(documentRef, "div", "dk-empty dk-empty--compact promo-tfs-done");
    const facts = [
      counts.autoLinked ? `Linked ${plural(counts.autoLinked, "draft")} automatically` : "",
      linked ? `${linked} linked by you` : "",
      ignored ? `${ignored} ignored` : "",
      `${plural((counts.alreadyLinked || 0), "draft")} already linked`,
      counts.ignored ? `${counts.ignored} ignored before` : "",
    ].filter(Boolean);
    empty.append(el(documentRef, "p", "dk-empty__title", "Typefully is in sync"), el(documentRef, "p", "dk-empty__desc", `${facts.join(" · ")}.`));
    body.append(empty);
    const links = linkedJustNow();
    if (!links.length) return;
    const section = el(documentRef, "section", "promo-tfs-links");
    section.setAttribute("aria-labelledby", "promo-tfs-links-title");
    const title = el(documentRef, "h3", "promo-tfs-links__title", "Linked just now");
    title.id = "promo-tfs-links-title";
    const list = el(documentRef, "ul", "promo-tfs-links__list");
    for (const { draft, unit, by } of links) {
      const item = el(documentRef, "li", "promo-tfs-links__item");
      const where = el(documentRef, "span", "promo-tfs-links__post");
      where.append(
        el(documentRef, "span", "promo-tfs-links__arrow", "→ "),
        el(documentRef, "span", "", unit?.title || "Post"),
      );
      const meta = el(documentRef, "span", "promo-tfs-links__meta");
      meta.append(
        el(documentRef, "span", "dk-mono", unit ? whenText(unit.plannedDate, unit.plannedTime) : ""),
        el(documentRef, "span", "", by),
      );
      item.append(el(documentRef, "span", "promo-tfs-links__draft", draftLine(draft)), where, meta);
      list.append(item);
    }
    section.append(title, list);
    body.append(section);
  }

  /** The first line a person would recognise a draft by. */
  function draftLine(draft) {
    return (draft.title || Object.values(draft.posts || {}).flat()[0] || "(empty draft)").split("\n")[0];
  }

  /** Drafts this sync linked: automatically, then by the person here. */
  function linkedJustNow() {
    const units = unitsById();
    const auto = (result?.drafts || [])
      .filter((draft) => draft.state === "auto" && draft.unitId)
      .map((draft) => ({ draft, unit: units.get(draft.unitId), by: "auto" }));
    const mine = queue
      .filter((draft) => !draft.bulk && answered.get(keyOf(draft))?.kind === "linked")
      .map((draft) => ({ draft, unit: units.get(answered.get(keyOf(draft)).unitId), by: "by you" }));
    return [...auto, ...mine];
  }

  function render() {
    const active = documentRef.activeElement;
    if (nextFocus) focusKey = nextFocus;
    else if (active?.dataset?.focus && dialog.contains?.(active)) focusKey = active.dataset.focus;
    nextFocus = null;
    focusables = new Map();
    dialog.replaceChildren();
    const form = el(documentRef, "form", "promo-tfs__form");
    form.method = "dialog";
    form.addEventListener("submit", (event) => event.preventDefault?.());
    const head = el(documentRef, "div", "dk-dialog__head");
    const titles = el(documentRef, "div", "promo-tfs__titles");
    const heading = el(documentRef, "h2", "", "Match Typefully drafts");
    heading.id = "promo-tfs-title";
    titles.append(heading, el(documentRef, "p", "promo-tfs__lede", SYNC_SENTENCE));
    const close = el(documentRef, "button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => dialog.close());
    head.append(titles, focusable(close, "close"));

    const body = el(documentRef, "div", "dk-dialog__body promo-tfs__body");
    body.append(status);
    const foot = el(documentRef, "div", "dk-dialog__foot promo-tfs__foot");
    const draft = result ? current() : null;
    if (lastIgnored && !error && result) {
      const label = lastIgnored.bulk ? `Undo ignore (${lastIgnored.drafts.length})` : "Undo ignore";
      const undo = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm promo-tfs-undo", label);
      undo.type = "button";
      undo.addEventListener("click", () => void undoIgnore());
      foot.append(focusable(undo, "undo"));
    }
    if (running && !result) {
      const loading = el(documentRef, "div", "promo-tfs-loading");
      const spinner = el(documentRef, "span", "dk-spinner dk-spinner--lg");
      spinner.setAttribute("aria-hidden", "true");
      loading.append(spinner, el(documentRef, "p", "promo-tfs-loading__text", "Checking Typefully drafts…"));
      body.append(loading);
    } else if (error) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", error);
      callout.setAttribute("role", "alert");
      body.append(callout);
      const again = el(documentRef, "button", "dk-button dk-button--primary", "Try again");
      again.type = "button";
      again.disabled = running;
      if (running) again.setAttribute("aria-busy", "true");
      again.addEventListener("click", () => void run());
      foot.append(focusable(again, "again"));
    } else if (draft?.bulk) {
      renderGroup(body, draft);
      foot.append(
        action(`Not in DataOps: ignore all ${draft.drafts.length}`, "I", "primary", () => void ignore(draft)),
        action("Go through them one by one", "O", "secondary", () => expandGroup(draft)),
      );
    } else if (draft) {
      renderReview(body, draft);
      const guess = draft.unitId && !taken.has(draft.unitId);
      const strong = guess && (draft.score || 0) >= STRONG_GUESS;
      foot.append(
        // One primary: link a strong guess; with a weak guess, picking the right post is the likely answer.
        action("Same post: link", "L", strong ? "primary" : "secondary", () => void link(draft, draft.unitId), { disabled: !guess || picking }),
        action("Different post: pick another", "P", guess && !strong ? "primary" : "secondary", () => openPicker(), { disabled: picking }),
        action("Not in DataOps: ignore", "I", guess ? "secondary" : "primary", () => void ignore(draft)),
      );
    } else {
      renderDone(body);
      const again = el(documentRef, "button", "dk-button dk-button--secondary", "Check again");
      again.type = "button";
      again.disabled = running;
      if (running) again.setAttribute("aria-busy", "true");
      again.addEventListener("click", () => void run());
      const finish = el(documentRef, "button", "dk-button dk-button--primary", "Done");
      finish.type = "button";
      finish.addEventListener("click", () => dialog.close());
      foot.append(focusable(again, "again"), focusable(finish, "done"));
    }
    // No empty bordered foot (the loading step has nothing to offer yet).
    if (foot.children.length) form.append(head, body, foot);
    else form.append(head, body);
    dialog.append(form);
    if (picking && pickerInput) {
      pickerInput.focus?.();
      pickerInput.setSelectionRange?.(pickQuery.length, pickQuery.length);
    } else if (dialog.open) {
      restoreFocus(foot);
    }
  }

  /** The same control as before the render if it is still there and enabled, else the step's primary answer. */
  function restoreFocus(foot) {
    const usable = (node) => node && !node.disabled && !node.hidden;
    const same = focusKey ? focusables.get(focusKey) : null;
    const answers = [...foot.children].filter((node) => node.dataset?.focus && usable(node));
    const primary = answers.find((node) => String(node.className).includes("dk-button--primary"));
    const target = usable(same) ? same : primary || answers[0] || focusables.get("close");
    target?.focus?.();
  }

  paintButton();
  button.addEventListener("click", () => {
    if (!result && !running) void run({ openAfter: true });
    else show();
  });

  return {
    button,
    dialog,
    run,
    /** Update button freshness/status from plan.typefullySync without triggering a POST. */
    syncState(info) {
      planSync = info || null;
      paintButton();
    },
    /** Show the button to an owner only (the API refuses everyone else). Never auto-POSTs on load. */
    setOwner(value) {
      button.hidden = !value;
    },
  };
}

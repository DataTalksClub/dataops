// One podcast episode as a record page (dakit docs/record-detail.md): the way
// back to Podcast, what the episode is and where it stands, the one step it
// waits for with the control that does it, then its publication, its details
// and its notes. Nothing here is long enough to hide, so there are no closed rows. Edit turns the page into a form in place. Writes carry the
// episode's version, and a version conflict keeps what the operator typed and
// offers the latest record.
import { canOfferPath } from "../../core/access.js";
import { namedLink, recordLayout, recordSkeletonMarkup } from "../../core/record.js";
import { button, element, field, formatDate, input, messageArea, select } from "./dom.js";
import { buildPublication, samePublication } from "./publication-model.js";
import { publicationBody, publicationFormFields } from "./publication-section.js";
import {
  EPISODE_STATUSES, episodeCode, episodeKeyDate, episodeNextStep, episodeTitle, guestNames, LINK_KINDS,
  parseGuestNames, releaseAssignmentLabel, releaseAssignmentState, RELEASE_ASSIGNMENT_STATES,
  statusLabel,
} from "./model.js";
import { episodeFlag } from "./seasons-model.js";

const NOTES_MAX = 2000;

// The lifecycle state reads as a word; the tone separates in-flight from done.
const STATUS_TONES = Object.freeze({ recorded: "info", edited: "info", scheduled: "warning", published: "success" });

export function conflictMessage(error) {
  return `This episode changed since you opened it: ${error?.message || "version conflict"}. `
    + "Reload it to see the latest, then make your change again.";
}

function describeError(error, verb) {
  if (error?.status === 409) return conflictMessage(error);
  return `Could not ${verb}: ${error?.message || "request failed"}`;
}

function showFailure(documentRef, messages, error, verb, actions, episode) {
  if (error?.status === 409) {
    const reload = button(documentRef, "Reload episode", "secondary");
    reload.addEventListener("click", () => actions.reload(episode.id));
    return messages.show("conflict", conflictMessage(error), [reload]);
  }
  return messages.show("error", describeError(error, verb));
}

/** Run a write from `trigger`, busy while it is out; a failure lands in `messages`. */
async function attempt(trigger, verb, run, { documentRef, messages, actions, episode }) {
  if (trigger?.getAttribute?.("aria-busy") === "true") return;
  trigger?.setAttribute?.("aria-busy", "true");
  trigger?.setAttribute?.("aria-disabled", "true");
  messages.clear();
  try {
    await run();
  } catch (error) {
    trigger?.removeAttribute?.("aria-busy");
    trigger?.removeAttribute?.("aria-disabled");
    showFailure(documentRef, messages, error, verb, actions, episode);
  }
}

/** "23 Dec 2026, 17:00" for a recording with a known start time. */
function recordingText(episode) {
  const date = formatDate(episode.recordingDate);
  return date && episode.recordingTime ? `${date}, ${episode.recordingTime}` : date;
}

/** The date that decides what to do with the episode, as the head says it. */
function headDate(episode) {
  const key = episodeKeyDate(episode);
  if (!key.value) return null;
  if (key.kind === "release") {
    const word = episode.status === "published" ? "Released" : "Release";
    return { kind: "release", text: `${word} ${formatDate(key.value)}` };
  }
  // "Recording", not "Recorded": the status badge beside it already uses that word.
  const fact = { kind: "recording", text: `Recording ${recordingText(episode)}` };
  if (episode.recordingTime && episode.recordingTimeZone) fact.title = `${episode.recordingTime} in ${episode.recordingTimeZone}`;
  return fact;
}

function contextLine(documentRef, episode, listHref) {
  if (!episode.season) return ["Episode"];
  const season = element(documentRef, "a", "", `Season ${episode.season}`);
  season.href = `${listHref.split("?")[0]}?view=seasons`;
  return ["Episode · ", season];
}

// Asks before an episode leaves the pipeline; the confirming button is the
// destructive one.
function openCancelDialog(documentRef, { trigger, title, onConfirm }) {
  const dialog = element(documentRef, "dialog", "dk-dialog podcast-dialog podcast-cancel-dialog");
  const heading = element(documentRef, "h2", "", "Cancel this episode?");
  heading.id = "podcast-cancel-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const head = element(documentRef, "div", "dk-dialog__head");
  head.append(heading);
  const body = element(documentRef, "div", "dk-dialog__body");
  body.append(element(
    documentRef,
    "p",
    "",
    `“${title}” leaves the Pipeline and is marked Cancelled. You can give it another status later from the More menu.`,
  ));
  const foot = element(documentRef, "div", "dk-dialog__foot");
  const keep = button(documentRef, "Keep episode", "secondary", "");
  const confirm = button(documentRef, "Cancel episode", "danger", "");
  confirm.dataset.podcastAction = "confirm-cancel";
  keep.addEventListener("click", () => dialog.close());
  confirm.addEventListener("click", () => {
    dialog.close();
    onConfirm();
  });
  foot.append(keep, confirm);
  dialog.append(head, body, foot);
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  });
  documentRef.body.append(dialog);
  dialog.showModal?.();
  return dialog;
}

function episodeHead(documentRef, episode, { editing, actions, listHref, today, messages, step }) {
  const context = { documentRef, messages, actions, episode };
  const badges = [{ label: statusLabel(episode.status), tone: STATUS_TONES[episode.status], attrs: { "data-episode-status": episode.status } }];
  const flag = episodeFlag(episode, today);
  if (flag) {
    badges.push({ label: flag.kind === "stale" ? "Stuck" : "Late", tone: "warning", attrs: { "data-episode-flag": flag.kind, title: flag.text } });
  }
  const code = episodeCode(episode);
  const date = headDate(episode);
  const facts = [];
  if (code) facts.push({ text: code, data: true, attrs: { "data-episode-code": "" } });
  if (date) facts.push({ text: date.text, title: date.title, attrs: { "data-episode-date": date.kind } });
  // An untitled episode is already named after its guests.
  if (String(episode.title || "").trim() && guestNames(episode)) facts.push(`with ${guestNames(episode)}`);
  const options = {
    document: documentRef,
    back: { label: "Podcast", href: listHref },
    context: contextLine(documentRef, episode, listHref),
    title: episodeTitle(episode),
    titleAttrs: { tabindex: "-1" },
    status: badges,
    facts,
  };
  if (editing) return recordLayout.head(options);
  const mark = (status) => (event) => attempt(event?.currentTarget, "change the status", () => actions.update(episode, { status }), context);
  options.secondary = step.action === "edit" ? [] : [{
    label: "Edit",
    attrs: { "data-podcast-action": "edit" },
    onClick: () => actions.edit(episode),
  }];
  // Ticking a stage's Task on the Card moves the status; these correct it.
  options.more = EPISODE_STATUSES.filter((status) => status !== episode.status && status !== "cancelled").map((status) => ({
    label: `Mark ${statusLabel(status).toLowerCase()}`,
    attrs: { "data-podcast-status": status },
    onClick: mark(status),
  }));
  if (episode.status !== "cancelled") {
    options.more.push({
      label: "Cancel episode…",
      danger: true,
      attrs: { "data-podcast-status": "cancelled" },
      onClick: (event) => openCancelDialog(documentRef, {
        trigger: event?.currentTarget?.closest?.(".dk-record__more")?.querySelector?.("[data-dk-record-more]"),
        title: episodeTitle(episode),
        onConfirm: () => attempt(null, "cancel the episode", () => actions.update(episode, { status: "cancelled" }), context),
      }),
    });
  }
  return recordLayout.head(options);
}

function nextBand(documentRef, episode, step, flag, context) {
  const { actions } = context;
  const variant = step.idle ? "secondary" : "primary";
  let action = null;
  if (step.action === "open-card") {
    // A link to the Card's own address: the app opens it over the episode.
    action = {
      label: "Open Card",
      variant,
      href: `/cards?cardId=${encodeURIComponent(episode.card.id)}`,
      attrs: { "data-card-id": episode.card.id, "data-podcast-action": "open-card" },
    };
  } else if (step.action === "create-card") {
    action = {
      label: "Create Card",
      variant,
      attrs: { "data-podcast-action": "create-card" },
      onClick: (event) => attempt(event?.currentTarget, "create the Card", () => actions.createCard(episode), context),
    };
  } else if (step.action === "edit") {
    action = { label: "Edit episode", variant, attrs: { "data-podcast-action": "edit" }, onClick: () => actions.edit(episode) };
  }
  // A stuck or late episode says why here, where the step is read.
  const reason = flag ? `${flag.text.replace(/^Stuck: /, "").replace(/^./, (letter) => letter.toUpperCase())}.` : "";
  const meta = [reason, step.meta].filter(Boolean).join(" ");
  return recordLayout.next({ document: documentRef, text: step.text, meta, idle: step.idle, action });
}

function detailsFacts(documentRef, episode, shownDate) {
  const rows = [];
  if (shownDate !== "recording") rows.push(["Recording", recordingText(episode)]);
  if (episode.websiteSlug) rows.push(["Website slug", element(documentRef, "span", "dk-mono", episode.websiteSlug)]);
  const docUrl = episode.card?.podcastDocUrl || episode.podcastDocUrl;
  if (docUrl) {
    const doc = canOfferPath(docUrl)
      ? namedLink("Guest document", docUrl)
      : element(documentRef, "span", "", "Guest document");
    doc.dataset.podcastGuestDocLink = "";
    rows.push(["Guest", doc]);
  }
  return rows.filter(([, value]) => value);
}

/**
 * The changed fields between the record and the form, as a PUT body. Throws an
 * Error carrying a message when the publication fields cannot be built.
 */
export function formChanges(episode, values, nowIso = new Date().toISOString()) {
  const changes = {};
  const text = (value) => String(value ?? "").trim();
  const nullable = (value) => (text(value) ? text(value) : null);
  const number = (value) => (text(value) ? Number(text(value)) : null);
  const title = nullable(values.title);
  if (title !== (episode.title || null)) changes.title = title;
  const guests = parseGuestNames(values.guests, episode.guests);
  if (JSON.stringify(guests) !== JSON.stringify(episode.guests || [])) changes.guests = guests;
  for (const name of ["season", "episode"]) {
    const next = number(values[name]);
    if (next !== (episode[name] ?? null)) changes[name] = next;
  }
  for (const name of ["recordingDate", "releaseDate", "websiteSlug", "notes"]) {
    const next = nullable(values[name]);
    if (next !== (episode[name] || null)) changes[name] = next;
  }
  const assignmentState = values.releaseAssignmentStatus || "unassigned";
  if (assignmentState !== releaseAssignmentState(episode))
    changes.releaseAssignmentStatus = assignmentState;
  if (["season", "episode", "releaseDate"].some((name) => Object.hasOwn(changes, name)))
    changes.releaseAssignmentStatus = assignmentState;
  if (Object.hasOwn(values, "audioScheduledLocal")) {
    const built = buildPublication(episode.publication, values, nowIso);
    if (built.error) throw new Error(built.error);
    if (!samePublication(built.value, episode.publication)) changes.publication = built.value;
  }
  const links = {};
  for (const kind of LINK_KINDS) {
    const value = text(values[`link-${kind.id}`]);
    if (value) links[kind.id] = value;
  }
  if (JSON.stringify(links) !== JSON.stringify(Object.fromEntries(
    LINK_KINDS.filter((kind) => episode.links?.[kind.id]).map((kind) => [kind.id, episode.links[kind.id]]),
  ))) changes.links = links;
  return changes;
}

function editForm(documentRef, episode, actions, messages) {
  const form = element(documentRef, "form", "podcast-edit-form dk-stack");
  form.noValidate = true;
  form.setAttribute("aria-label", "Edit episode");
  const controls = {
    title: input(documentRef, "title", episode.title),
    guests: input(documentRef, "guests", guestNames(episode)),
    season: input(documentRef, "season", episode.season, "number"),
    episode: input(documentRef, "episode", episode.episode, "number"),
    recordingDate: input(documentRef, "recordingDate", episode.recordingDate, "date"),
    releaseDate: input(documentRef, "releaseDate", episode.releaseDate, "date"),
    releaseAssignmentStatus: select(
      documentRef,
      "releaseAssignmentStatus",
      RELEASE_ASSIGNMENT_STATES.map((value) => [value, releaseAssignmentLabel(value)]),
      releaseAssignmentState(episode),
    ),
    websiteSlug: input(documentRef, "websiteSlug", episode.websiteSlug),
    notes: element(documentRef, "textarea", "dk-textarea"),
  };
  const publication = publicationFormFields(documentRef, episode);
  Object.assign(controls, publication.controls);
  controls.title.maxLength = 300;
  controls.season.min = "1";
  controls.episode.min = "1";
  controls.notes.name = "notes";
  controls.notes.rows = 4;
  controls.notes.maxLength = NOTES_MAX;
  controls.notes.value = episode.notes || "";
  controls.title.dataset.dkAutofocus = "";
  const numbers = element(documentRef, "div", "podcast-form-pair");
  numbers.append(field(documentRef, "Season", controls.season), field(documentRef, "Episode", controls.episode));
  const dates = element(documentRef, "div", "podcast-form-pair");
  dates.append(
    field(documentRef, "Recording date", controls.recordingDate),
    field(documentRef, "Intended release date", controls.releaseDate, "Choose a Friday release slot. Provisional and final assignments reserve it."),
  );
  const links = element(documentRef, "fieldset", "podcast-form-links");
  links.append(element(documentRef, "legend", "dk-label", "Links"));
  for (const kind of LINK_KINDS) {
    const control = input(documentRef, `link-${kind.id}`, episode.links?.[kind.id], "url");
    control.placeholder = "https://";
    controls[`link-${kind.id}`] = control;
    links.append(field(documentRef, kind.label, control));
  }
  form.append(
    field(documentRef, "Title", controls.title),
    field(documentRef, "Guests", controls.guests, "Comma-separated names."),
    numbers,
    dates,
    field(documentRef, "Release assignment", controls.releaseAssignmentStatus, "Set to Provisional while planning; set to Final immediately after the stream/recording."),
    links,
    publication.fieldset,
    field(documentRef, "Website slug", controls.websiteSlug),
    field(documentRef, "Notes", controls.notes),
  );
  const footer = element(documentRef, "div", "dk-form-actions podcast-form-actions");
  const save = button(documentRef, "Save episode", "primary", "");
  save.type = "submit";
  save.dataset.podcastAction = "save";
  const cancel = button(documentRef, "Cancel", "secondary", "");
  cancel.addEventListener("click", () => actions.cancelEdit());
  footer.append(save, cancel);
  form.append(footer);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (save.getAttribute("aria-busy") === "true") return;
    const values = Object.fromEntries(
      Object.entries(controls).map(([name, control]) => [name, control.type === "checkbox" ? control.checked : control.value]),
    );
    let changes;
    try {
      changes = formChanges(episode, values);
    } catch (error) {
      messages.show("error", error.message);
      return;
    }
    if (!Object.keys(changes).length) {
      actions.cancelEdit();
      return;
    }
    if (!String(values.title || "").trim() && !(changes.guests ?? episode.guests ?? []).length) {
      messages.show("error", "An episode needs a title or at least one guest.");
      return;
    }
    const assigned = values.releaseAssignmentStatus === "provisional" || values.releaseAssignmentStatus === "final";
    if (assigned && (!String(values.season || "").trim() || !String(values.episode || "").trim() || !String(values.releaseDate || "").trim())) {
      messages.show("error", "A provisional or final assignment needs a season, episode and Friday release date.");
      return;
    }
    if (!assigned && String(values.releaseDate || "").trim()) {
      messages.show("error", "Choose Provisional when you assign a release date.");
      return;
    }
    if (values.releaseAssignmentStatus === "final" && episode.status === "booked") {
      messages.show("error", "Set the assignment to Final after the episode is recorded.");
      return;
    }
    save.setAttribute("aria-busy", "true");
    save.setAttribute("aria-disabled", "true");
    messages.clear();
    try {
      await actions.update(episode, changes);
    } catch (error) {
      save.removeAttribute("aria-busy");
      save.removeAttribute("aria-disabled");
      showFailure(documentRef, messages, error, "save the episode", actions, episode)?.focus?.();
    }
  });
  return form;
}

/** The way back alone, for a page that has no episode to show. */
function backOnlyHead(documentRef, listHref, title = "") {
  return recordLayout.head({ document: documentRef, back: { label: "Podcast", href: listHref }, title });
}

/** The episode's page while it loads: the way back, then where the record will land. */
export function renderEpisodeLoading(root, { documentRef, listHref }) {
  const holder = element(documentRef, "div", "podcast-episode-loading");
  const skeleton = element(documentRef, "div");
  skeleton.innerHTML = recordSkeletonMarkup("Loading episode");
  holder.append(backOnlyHead(documentRef, listHref), skeleton);
  root.append(holder);
}

/** No episode at this address, or it could not be read: say which, offer Retry and the way back. */
export function renderEpisodeUnavailable(root, { documentRef, listHref, error = "", onRetry }) {
  const retry = button(documentRef, "Retry", "secondary", "");
  retry.addEventListener("click", () => onRetry());
  const text = error
    ? `The episode could not be loaded: ${error}`
    : "No episode lives at this address. It may have been deleted.";
  const message = element(documentRef, "p", "podcast-episode-unavailable", text);
  message.setAttribute("role", error ? "alert" : "status");
  const controls = element(documentRef, "div", "dk-cluster");
  controls.append(retry);
  root.append(recordLayout.record({
    document: documentRef,
    className: "podcast-episode",
    head: backOnlyHead(documentRef, listHref, error ? "Episode unavailable" : "Episode not found"),
    main: [message, controls],
  }));
}

/** Fill `root` with the episode's page: the record, or its edit form in place. */
export function renderEpisodePage(root, { documentRef, episode, editing, notice, actions, listHref, today }) {
  const messages = messageArea(documentRef, "podcast-message");
  if (notice) messages.show("status", notice);
  const step = episodeNextStep(episode);
  const head = episodeHead(documentRef, episode, { editing, actions, listHref, today, messages, step });
  if (editing) {
    root.append(recordLayout.record({
      document: documentRef,
      className: "podcast-episode podcast-episode--editing",
      head,
      main: [messages.node, editForm(documentRef, episode, actions, messages)],
    }));
    return;
  }
  const context = { documentRef, messages, actions, episode };
  const shownDate = headDate(episode)?.kind || "";
  let finalize = null;
  if (releaseAssignmentState(episode) === "provisional" && episode.status !== "booked" && episode.status !== "cancelled") {
    finalize = button(documentRef, "Finalize release slot", "secondary");
    finalize.dataset.podcastAction = "finalize-release-assignment";
    finalize.addEventListener("click", () => attempt(
      finalize,
      "finalize the release slot",
      () => actions.update(episode, { releaseAssignmentStatus: "final" }),
      context,
    ));
  }
  const main = [];
  const publication = publicationBody(documentRef, episode, { shownDate, finalize });
  if (publication.length) {
    main.push(recordLayout.section({
      document: documentRef,
      title: "Publication",
      className: "podcast-publication",
      body: publication,
    }));
  }
  const notes = String(episode.notes || "").trim();
  if (notes) {
    main.push(recordLayout.section({
      document: documentRef,
      title: "Notes",
      body: element(documentRef, "p", "podcast-notes", notes),
    }));
  }
  const facts = detailsFacts(documentRef, episode, shownDate);
  const band = element(documentRef, "div", "podcast-episode__lead");
  band.append(messages.node, nextBand(documentRef, episode, step, episodeFlag(episode, today), context));
  root.append(recordLayout.record({
    document: documentRef,
    className: "podcast-episode",
    attrs: { "data-episode-id": episode.id },
    head,
    next: band,
    aside: facts.length
      ? [recordLayout.section({
        document: documentRef,
        title: "Details",
        body: recordLayout.facts(facts, { document: documentRef }),
      })]
      : [],
    main,
  }));
}

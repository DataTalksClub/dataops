import { opensInNewTab } from "../../core/links.js";

// The Livestream section of an event Card. The Card holds only the opt-in
// (mode, privacy, an optional Zoom meeting override); the website runs the
// one livestream state machine and schedule, and this section reads its
// state back: a status pill, the public watch link, the Studio page, the
// prepare time and the last error, with Retry only when the website failed.
// One primary action: Save. See docs/card-livestream.md.

export const STREAM_LINK_SOP = "sop.website.add-the-link-of-the-stream-to-the-website";

const MODE_LABELS = { off: "Off", auto: "Automatic", manual: "Manual" };
const PRIVACY_LABELS = { public: "Public", unlisted: "Unlisted" };
const MODE_HINTS = {
  off: "",
  auto: "Prepared an hour before; goes live when the host starts Zoom.",
  manual: "No automation: the team runs the stream by hand.",
};
// The website's states, worded for operators; the pill reuses the Event time fill-only styles.
const STATE_WORDS = {
  off: "Off", waiting: "Scheduled", prepared: "Prepared", starting: "Starting", live: "Live",
  sent: "Live, email sent", manual: "Manual", failed: "Failed", cancelled: "Cancelled", finished: "Finished",
};
const STATE_STYLE = {
  off: "released", waiting: "proposed", prepared: "proposed", starting: "proposed", live: "approved",
  sent: "approved", manual: "released", failed: "deferred", cancelled: "released", finished: "released",
};
// What DataOps knows when the website has not answered yet.
const SYNC_WORDS = {
  pending: ["Sending", "proposed"],
  "waiting-listing": ["Waiting for the listing", "proposed"],
  "not-ready": ["Website not ready", "proposed"],
  "not-configured": ["Not connected", "proposed"],
  blocked: ["Needs attention", "deferred"],
  failed: ["Not sent", "deferred"],
};
const POLL_MS = 3000;
const POLL_LIMIT = 10;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function select(options, value) {
  const control = el("select", "dk-select");
  for (const [key, label] of Object.entries(options)) {
    const option = el("option", "", label);
    option.value = key;
    control.append(option);
  }
  control.value = value;
  return control;
}

function field(id, labelText, control, hint) {
  const wrap = el("div", "card-event-time__field");
  const label = el("label", "dk-label", labelText);
  label.htmlFor = id;
  control.id = id;
  wrap.append(label, control);
  if (hint) wrap.append(hint);
  return wrap;
}

function formatInstant(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** The pill: the website's state when it answered, else what DataOps knows about sending. */
export function livestreamStatus(view) {
  const website = view?.website?.available ? view.website : null;
  const mode = view?.config?.mode || "off";
  if (website && website.state !== "unknown" && !(mode !== "off" && website.state === "off")) {
    return { text: website.stateLabel || STATE_WORDS[website.state] || website.state, style: STATE_STYLE[website.state] || "proposed", state: website.state };
  }
  if (mode === "off") return { text: "Off", style: "released", state: "off" };
  const sync = view?.sync?.status && SYNC_WORDS[view.sync.status];
  if (sync) return { text: sync[0], style: sync[1], state: view.sync.status };
  return { text: "Sending", style: "proposed", state: "pending" };
}

/** What went wrong, when something did: the website's last error, else why DataOps could not send. */
export function livestreamProblem(view) {
  const website = view?.website?.available ? view.website : null;
  if (website?.state === "failed") {
    return { text: website.lastError?.message || "The website could not run the livestream.", at: website.lastError?.at || null };
  }
  const status = view?.sync?.status;
  if ((view?.config?.mode || "off") !== "off" && (status === "failed" || status === "blocked")) {
    return { text: view.sync.message || "The livestream settings could not be sent.", at: null };
  }
  return null;
}

/** A neutral note on why nothing is happening yet, if any. */
export function livestreamMessage(view) {
  if ((view?.config?.mode || "off") === "off" || livestreamProblem(view)) return "";
  const status = view?.sync?.status;
  if (status && status !== "synced" && status !== "pending" && view.sync.message) return view.sync.message;
  // A sponsored Card is never published from the Card: its opt-in goes through the Event page linked on it.
  if (!view?.listing) return view?.link ? "Sent through the Event page linked on the Card." : "Sent once the Card is published to datatalks.club.";
  return "";
}

export const livestreamNeedsRetry = (view) => view?.website?.state === "failed" || view?.sync?.status === "failed";

/** A watch link reads as its short form (youtu.be/ID), which fits a phone row; the href stays as given. */
function watchText(url) {
  const id = /[?&]v=([A-Za-z0-9_-]{6,20})/.exec(url)?.[1] || /(?:youtu\.be\/|\/live\/)([A-Za-z0-9_-]{6,20})/.exec(url)?.[1];
  return id ? `youtu.be/${id}` : url.replace(/^https:\/\/(www\.)?/, "");
}

function link(href, text) {
  const anchor = el("a", "card-livestream__link", text);
  anchor.href = href;
  opensInNewTab(anchor);
  return anchor;
}

/** Read-back rows, only for the values the website has: watch, Studio, prepare/live time. */
function readBack(view) {
  const website = view?.website?.available ? view.website : null;
  const rows = [];
  if (website?.watchUrl) rows.push(["Watch", link(website.watchUrl, watchText(website.watchUrl))]);
  if (website?.studioPageUrl) rows.push(["Studio", link(website.studioPageUrl, "Open on datatalks.club")]);
  else if (website?.studioUrl) rows.push(["Studio", link(website.studioUrl, "Open YouTube Studio")]);
  const when = (label, value) => {
    const time = el("time", "", formatInstant(value));
    time.setAttribute("datetime", value);
    rows.push([label, time]);
  };
  if (website?.liveAt && (website.state === "live" || website.state === "sent")) when("Live since", website.liveAt);
  else if (website?.prepareAt && ["waiting", "prepared", "starting", "failed"].includes(website.state)) {
    when("Prepare time", website.prepareAt);
  }
  if (!rows.length) return null;
  const list = el("dl", "dk-dl card-livestream__readback");
  for (const [term, value] of rows) {
    const dd = el("dd");
    dd.append(value);
    list.append(el("dt", "", term), dd);
  }
  return list;
}

function paintPill(pill, view) {
  const status = livestreamStatus(view);
  pill.textContent = status.text;
  pill.setAttribute("data-eventLifecycleStatus", status.style);
  pill.dataset.livestreamState = status.state;
  // Off is said once, by the Mode control; the pill appears once there is something to report.
  pill.hidden = status.state === "off" && !pill.closest?.("[data-task-livestream]");
}

export function renderCardLivestream({ request, workApiUrl, reload, schedule = setTimeout }, card) {
  const section = el("form", "workflow-detail-section card-livestream");
  section.dataset.cardLivestream = "";
  section.noValidate = true;
  const url = workApiUrl(`/api/cards/${encodeURIComponent(card.id)}/livestream`);
  let view = null;
  let saving = false;

  const head = el("div", "card-event-time__head");
  head.append(el("h3", "card-event-time__title", "Livestream"));
  const pill = el("p", "card-event-lifecycle-status", "Loading…");
  pill.setAttribute("data-eventLifecycleStatus", "released");
  head.append(pill);
  section.append(head);

  const readBackSlot = el("div", "card-livestream__readback-slot");
  section.append(readBackSlot);

  // A failure is the reason this section needs attention: it leads, with Retry beside it.
  const problem = el("div", "dk-callout dk-callout--warning card-livestream__problem");
  problem.setAttribute("role", "alert");
  problem.dataset.livestreamProblem = "";
  const problemText = el("p", "dk-callout__body card-livestream__problem-text");
  const problemActions = el("div", "dk-callout__actions");
  problem.append(problemText, problemActions);
  problem.hidden = true;
  section.append(problem);

  const grid = el("div", "card-event-time__grid card-livestream__grid");
  const mode = select(MODE_LABELS, card.livestream?.mode || "off");
  const modeHint = el("p", "dk-hint");
  const privacy = select(PRIVACY_LABELS, card.livestream?.privacy || "public");
  const zoom = el("input", "dk-input");
  zoom.type = "text";
  zoom.inputMode = "numeric";
  zoom.autocomplete = "off";
  zoom.spellcheck = false;
  zoom.maxLength = 16;
  const zoomHint = el("p", "dk-hint");
  const modeField = field(`card-livestream-mode-${card.id}`, "Mode", mode, modeHint);
  const privacyField = field(`card-livestream-privacy-${card.id}`, "YouTube visibility", privacy);
  const zoomField = field(`card-livestream-zoom-${card.id}`, "Zoom meeting", zoom, zoomHint);
  grid.append(modeField, privacyField, zoomField);
  section.append(grid);

  const actions = el("div", "card-event-time__save");
  const save = el("button", "dk-button dk-button--primary dk-button--sm", "Save livestream");
  save.type = "submit";
  save.hidden = true;
  const retry = el("button", "dk-button dk-button--primary dk-button--sm", "Retry");
  retry.type = "button";
  retry.hidden = true;
  retry.dataset.livestreamRetry = "";
  problemActions.append(retry);
  const message = el("p", "dk-hint card-event-time__feedback");
  message.setAttribute("role", "status");
  message.dataset.livestreamMessage = "";
  actions.append(save, message);
  section.append(actions);

  const saved = () => ({
    mode: view?.config?.mode || card.livestream?.mode || "off",
    privacy: view?.config?.privacy || card.livestream?.privacy || "public",
    zoom: view?.config?.zoomMeetingSource === "override" ? view.config.zoomMeetingId || "" : "",
  });
  const typedZoom = () => zoom.value.replace(/[\s-]/g, "");
  const dirty = () => {
    const current = saved();
    return mode.value !== current.mode || (mode.value !== "off" && (privacy.value !== current.privacy || typedZoom() !== current.zoom));
  };
  const closed = () => Boolean(view?.closed);
  const layout = () => {
    const off = mode.value === "off";
    // Off has nothing else to choose: the details appear once a livestream is wanted.
    privacyField.hidden = off;
    zoomField.hidden = off;
    // Guidance is for before the stream: once it has started, the read-back says what happened.
    const started = ["starting", "live", "sent", "finished"].includes(view?.website?.state);
    modeHint.textContent = closed() ? "This Card is closed or its event was released, so it does not stream." : started ? "" : MODE_HINTS[mode.value] || "";
    modeHint.hidden = !modeHint.textContent;
    const eventMeeting = view?.config?.eventZoomMeetingId;
    zoom.placeholder = eventMeeting ? "Event's Zoom meeting" : "Meeting ID";
    zoomHint.textContent = eventMeeting
      ? "Leave empty to use the event's Zoom meeting."
      : "Leave empty to create a Zoom meeting an hour before.";
    mode.disabled = saving || (closed() && mode.value === "off");
    privacy.disabled = zoom.disabled = saving || closed();
    // One action at a time: Save appears once something changed; otherwise Retry, when shown, is the action.
    save.hidden = !saving && !dirty();
    save.disabled = saving;
    retry.className = `dk-button dk-button--${save.hidden ? "primary" : "secondary"} dk-button--sm`;
    actions.hidden = save.hidden && !message.textContent;
  };

  const paint = (next, { keepInput = true } = {}) => {
    // A refresh keeps what the operator is typing; the first load and a save take the stored opt-in.
    const keep = keepInput && view !== null && dirty();
    view = next;
    paintPill(pill, view);
    readBackSlot.replaceChildren();
    const rows = readBack(view);
    if (rows) readBackSlot.append(rows);
    readBackSlot.hidden = !rows;
    if (!keep) {
      const current = saved();
      mode.value = current.mode;
      privacy.value = current.privacy;
      zoom.value = current.zoom;
    }
    const trouble = livestreamProblem(view);
    problem.hidden = !trouble;
    problemText.replaceChildren();
    if (trouble) {
      problemText.append(trouble.text);
      if (trouble.at) {
        const time = el("time", "card-livestream__problem-time", ` Failed at ${formatInstant(trouble.at)}.`);
        time.setAttribute("datetime", trouble.at);
        problemText.append(time);
      }
    }
    retry.hidden = !livestreamNeedsRetry(view);
    message.textContent = livestreamMessage(view);
    layout();
  };

  let polls = 0;
  const refresh = async () => {
    try {
      const data = await request(url);
      paint(data.livestream);
      if (data.livestream?.sync?.status === "pending" && polls++ < POLL_LIMIT) {
        schedule(() => { if (section.isConnected) refresh(); }, POLL_MS);
      }
    } catch (error) {
      pill.textContent = "Unavailable";
      message.textContent = error?.message || "Could not load the livestream.";
      layout();
    }
  };
  schedule(() => { if (section.isConnected) refresh(); }, 0);

  for (const control of [mode, privacy, zoom]) {
    control.addEventListener("input", layout);
    control.addEventListener("change", layout);
  }

  section.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!view || !dirty()) return;
    const zoomValue = typedZoom();
    if (mode.value !== "off" && zoomValue && !/^\d{9,12}$/.test(zoomValue)) {
      message.textContent = "A Zoom meeting ID has 9 to 12 digits.";
      layout();
      zoom.focus?.();
      return;
    }
    saving = true;
    layout();
    message.textContent = "Saving…";
    try {
      const body = { action: "set", expectedVersion: view.cardVersion, mode: mode.value };
      if (mode.value !== "off") Object.assign(body, { privacy: privacy.value, zoomMeetingId: zoomValue || null });
      const data = await request(url, { method: "POST", body: JSON.stringify(body) });
      saving = false;
      paint(data.livestream, { keepInput: false });
      message.textContent = "Saved. The website follows within a minute.";
      layout();
      // The Card's version moved: the rest of the panel reloads to stay current.
      await reload?.();
    } catch (error) {
      saving = false;
      message.textContent = error?.message || "Could not save the livestream.";
      layout();
    }
  });

  retry.addEventListener("click", async () => {
    retry.disabled = true;
    message.textContent = "Retrying…";
    try {
      const data = await request(url, { method: "POST", body: JSON.stringify({ action: "retry" }) });
      polls = 0;
      paint(data.livestream);
    } catch (error) {
      message.textContent = error?.message || "Could not retry the livestream.";
    } finally {
      retry.disabled = false;
    }
  });
  return section;
}

/**
 * The read-only livestream state on the Card's stream-link Task: the same
 * pill, links and times as the Card, no controls. Changes stay on the Card.
 */
export function renderTaskLivestream({ request, workApiUrl, schedule = setTimeout }, cardId) {
  const section = el("section", "card-livestream card-livestream--task");
  section.dataset.taskLivestream = "";
  section.setAttribute("aria-label", "Livestream");
  const head = el("div", "card-event-time__head");
  head.append(el("h3", "card-event-time__title", "Livestream"));
  const pill = el("p", "card-event-lifecycle-status", "Loading…");
  pill.setAttribute("data-eventLifecycleStatus", "released");
  head.append(pill);
  const slot = el("div", "card-livestream__readback-slot");
  const message = el("p", "dk-hint card-livestream__message");
  section.append(head, slot, message);
  schedule(async () => {
    if (!section.isConnected) return;
    try {
      const data = await request(workApiUrl(`/api/cards/${encodeURIComponent(cardId)}/livestream`));
      const view = data.livestream;
      paintPill(pill, view);
      const rows = readBack(view);
      if (rows) slot.append(rows);
      message.textContent = livestreamProblem(view)?.text || livestreamMessage(view) || (view?.config?.mode === "off" ? "Turn the livestream on from the Card." : "");
    } catch (error) {
      pill.textContent = "Unavailable";
      message.textContent = error?.message || "Could not load the livestream.";
    }
  }, 0);
  return section;
}

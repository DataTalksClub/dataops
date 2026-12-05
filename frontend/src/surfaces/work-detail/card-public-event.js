import { opensInNewTab } from "../../core/links.js";
import { cardKind } from "../../core/card-kind.js";

// The Public event section of an event Card: the dedicated public description,
// the website speaker for each linked person, one explicit first Publish, then
// a visible auto-sync state with Retry on error. The internal description is
// never shown or sent from here, and the public description is saved exactly
// as typed (an adopted website text keeps its whitespace). Saving never waits
// for the website: the Card saves, and the sync follows. See
// docs/card-public-event.md.

const EVENT_FORMAT = /^(podcast|webinar|workshop)$/i;
// The Event time section's fill-only status styles, keyed by sync state.
const STATE_STYLE = {
  off: "released", ready: "released", queued: "proposed", syncing: "proposed",
  synced: "approved", failed: "deferred", blocked: "deferred", retired: "released",
};
const STATUS_WORDS = {
  off: "Not published",
  ready: "Ready to publish",
  queued: "Waiting to sync",
  syncing: "Syncing",
  synced: "Synced",
  failed: "Needs attention",
  blocked: "Needs attention",
  retired: "Finished",
};
const POLL_MS = 3000;
const POLL_LIMIT = 40;

export function isPublicEventCard(card, templates) {
  if (card?.publicSite) return true;
  if (card?.status && card.status !== "active") return false;
  const type = String(cardKind(card, templates)?.type || card?.templateDefinitionSnapshot?.type || "").trim();
  return EVENT_FORMAT.test(type) && !card.sponsored;
}

export function renderPublicEventSection(options, card, templates) {
  if (isPublicEventCard(card, templates)) return renderCardPublicEvent(options, card);
  if (!card?.templateId || card.sponsored || (card.status && card.status !== "active")
      || cardKind(card, templates) || card.templateDefinitionSnapshot?.type) return null;

  // A directly opened Card can load before the workspace's Template listing.
  const anchor = document.createElement("span");
  anchor.hidden = true;
  options.request(options.workApiUrl(`/api/templates/${encodeURIComponent(card.templateId)}`)).then((payload) => {
    const template = payload?.template || payload;
    if (anchor.isConnected && isPublicEventCard(card, [template])) {
      anchor.replaceWith(renderCardPublicEvent(options, card));
    }
  }, () => {});
  return anchor;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(id, labelText, control, hint, className = "") {
  const wrap = el("div", `card-event-time__field ${className}`.trim());
  const label = el("label", "dk-label", labelText);
  label.htmlFor = id;
  control.id = id;
  wrap.append(label, control);
  if (hint) wrap.append(el("p", "dk-hint", hint));
  return wrap;
}

export function renderCardPublicEvent({ request, workApiUrl, reload, schedule = setTimeout }, card) {
  const section = el("form", "workflow-detail-section card-public-event");
  section.dataset.cardPublicEvent = "";
  const apiUrl = workApiUrl(`/api/cards/${encodeURIComponent(card.id)}`);
  const statusUrl = workApiUrl(`/api/cards/${encodeURIComponent(card.id)}/public-event`);
  const published = Boolean(card.publicSite);
  let adopting = false;

  const head = el("div", "card-event-time__head");
  head.append(el("h3", "card-event-time__title", "Public event"));
  const state = el("p", "card-event-lifecycle-status", published ? STATUS_WORDS.queued : STATUS_WORDS.off);
  // The attribute the shared status pill styles match (`[data-eventLifecycleStatus=…]`, case-insensitive in HTML).
  state.setAttribute("data-eventLifecycleStatus", STATE_STYLE[published ? "queued" : "off"]);
  state.dataset.publicEventStatus = published ? "queued" : "off";
  head.append(state);
  section.append(head);

  const grid = el("div", "card-event-time__grid");
  const description = el("textarea", "dk-input");
  description.rows = 5;
  description.maxLength = 8000;
  description.value = card.publicDescription || "";
  grid.append(field(
    `card-public-description-${card.id}`,
    "Public description (datatalks.club)",
    description,
    published || card.publicDescription
      ? "Shown on the public listing. Separate from the Card description, which is never published."
      : "Shown on the public listing. Separate from the Card description, which is never published. Leave empty to adopt a linked Event page's text.",
    "card-public-event__description",
  ));

  const shorts = new Map((card.publicSpeakers || []).map((speaker) => [speaker.personId, speaker.short]));
  const speakerInputs = [];
  const people = Array.isArray(card.people) ? card.people.filter((name) => typeof name === "string" && name.trim()) : [];
  for (const person of people) {
    const input = el("input", "dk-input");
    input.type = "text";
    input.value = shorts.get(person) || "";
    input.placeholder = "website speaker, e.g. alexeygrigorev";
    input.autocapitalize = "none";
    input.spellcheck = false;
    speakerInputs.push({ person, input });
    grid.append(field(`card-public-speaker-${card.id}-${speakerInputs.length}`, `Website speaker: ${person}`, input));
  }
  if (!people.length) grid.append(el("p", "dk-hint card-event-time__note", "Link the speakers on this Card to choose their website speaker."));
  section.append(grid);

  const checks = el("ul", "dk-hint card-public-event__checks");
  checks.hidden = true;
  checks.dataset.publicEventCheck = "";
  section.append(checks);

  const message = el("p", "dk-hint card-event-time__feedback");
  message.setAttribute("role", "status");
  const link = el("a", "card-public-event__link");
  link.hidden = true;
  opensInNewTab(link);

  const actions = el("div", "card-event-time__save");
  const submit = el("button", "dk-button dk-button--primary dk-button--sm", published ? "Save public fields" : "Publish to datatalks.club");
  submit.type = "submit";
  const check = el("button", "dk-button dk-button--secondary dk-button--sm", "Check website");
  check.type = "button";
  check.hidden = true;
  check.dataset.publicEventCheckButton = "";
  const retry = el("button", "dk-button dk-button--secondary dk-button--sm", "Retry");
  retry.type = "button";
  retry.hidden = true;
  retry.dataset.publicEventRetry = "";
  actions.append(submit, check, retry, message, link);
  section.append(actions);

  const paint = (view) => {
    const status = view?.status || (published ? "queued" : view?.ready ? "ready" : "off");
    state.textContent = STATUS_WORDS[status] || status;
    adopting = !published && view?.mode === "adopt";
    if (adopting) {
      state.textContent = view.ready ? "Ready to link" : "Not linked";
      submit.textContent = "Link existing event";
    }
    state.setAttribute("data-eventLifecycleStatus", STATE_STYLE[status] || "proposed");
    state.dataset.publicEventStatus = status;
    const needsAttention = status === "failed" || status === "blocked";
    message.textContent = view?.progress
      ? `Uploading the cover: ${view.progress.uploaded} of ${view.progress.total} parts.`
      : view?.message || (!published ? view?.blocker?.message || "" : "");
    retry.hidden = !needsAttention;
    // Adoption is checked against the website before it binds; a blocked adoption is checked again before Retry.
    check.hidden = !(view?.mode === "adopt" && (!published || needsAttention));
    if (view?.publicUrl) { link.href = view.publicUrl; link.textContent = view.publicUrl.replace(/^https:\/\//, ""); link.hidden = false; }
  };

  const paintCheck = (result) => {
    checks.replaceChildren();
    if (!result) { checks.hidden = true; return; }
    checks.hidden = false;
    if (result.error) { checks.append(el("li", "", result.error.message)); return; }
    if (result.ok) {
      const summary = result.seedDescription
        ? "Matches the website. Linking copies its description exactly and changes nothing there."
        : "Matches the website. Linking changes nothing there.";
      checks.append(el("li", "", summary));
    }
    for (const entry of result.fields || []) {
      if (entry.equal) continue;
      const cardValue = JSON.stringify(entry.card ?? null);
      const siteValue = JSON.stringify(entry.site ?? null);
      const note = entry.note ? ` (${entry.note})` : "";
      checks.append(el("li", "", `Differs, ${entry.field}: Card ${cardValue}, website ${siteValue}${note}`));
    }
  };

  let polls = 0;
  const refresh = async () => {
    try {
      const data = await request(statusUrl);
      paint(data.publicEvent);
      const status = data.publicEvent?.status;
      if ((status === "queued" || status === "syncing") && polls++ < POLL_LIMIT) {
        schedule(() => { if (section.isConnected) refresh(); }, POLL_MS);
      }
    } catch (error) {
      message.textContent = error?.message || "Could not load the sync status.";
    }
  };
  // The section is returned before the panel mounts it: load the status on the next turn, not while detached.
  schedule(() => { if (section.isConnected) refresh(); }, 0);

  const collectSpeakers = () => speakerInputs
    .map(({ person, input }) => ({ short: input.value.trim().toLowerCase(), personId: person }))
    .filter((speaker) => speaker.short);

  async function saveFields() {
    // Exact text: whitespace is part of an adopted description. An all-blank field clears it.
    const text = description.value.trim() ? description.value : null;
    const response = await request(apiUrl, {
      method: "PUT",
      body: JSON.stringify({ expectedVersion: card.version, publicDescription: text, publicSpeakers: collectSpeakers() }),
    });
    return response.card.version;
  }

  section.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    message.textContent = published ? "Saving public fields…" : adopting ? "Linking the existing event…" : "Publishing to datatalks.club…";
    try {
      const version = await saveFields();
      if (!published) {
        await request(statusUrl, { method: "POST", body: JSON.stringify({ action: "publish", expectedVersion: version }) });
      }
      await reload();
    } catch (error) {
      message.textContent = error?.message || "Could not save the public fields.";
      submit.disabled = false;
    }
  });
  check.addEventListener("click", async () => {
    check.disabled = true;
    message.textContent = "Checking the website…";
    try {
      const data = await request(workApiUrl(`/api/cards/${encodeURIComponent(card.id)}/public-event?check=1`));
      paint(data.publicEvent);
      paintCheck(data.publicEvent?.check);
    } catch (error) {
      message.textContent = error?.message || "Could not check the website.";
    } finally {
      check.disabled = false;
    }
  });
  retry.addEventListener("click", async () => {
    retry.disabled = true;
    message.textContent = "Retrying the sync…";
    try {
      await request(statusUrl, { method: "POST", body: JSON.stringify({ action: "retry" }) });
      polls = 0;
      await refresh();
    } catch (error) {
      message.textContent = error?.message || "Could not retry the sync.";
    } finally {
      retry.disabled = false;
    }
  });
  return section;
}

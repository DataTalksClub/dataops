// The publication block of an episode: its links, and while it is on its way
// out its release slot, what is scheduled, what is verified public, and
// whether the website is out. Read view for the episode page and the
// controls the edit form adds. Readiness comes from the API.
import { recordLayout } from "../../core/record.js";
import { element, field, formatDate, icon, input } from "./dom.js";
import { LINK_KINDS, releaseAssignmentLabel, releaseAssignmentState } from "./model.js";
import {
  formatPublicationTime, proofLinks, publicationFormValues, readinessOf,
  SPOTIFY_LABELS, TRANSCRIPT_LABELS, WEBSITE_LABELS,
} from "./publication-model.js";

const TONES = Object.freeze({
  "not-recorded": "dk-chip",
  scheduled: "dk-badge dk-badge--info",
  "awaiting-public-check": "dk-badge dk-badge--warning",
  public: "dk-badge dk-badge--success",
  reviewed: "dk-badge dk-badge--success",
  released: "dk-badge dk-badge--success",
  "observed-live": "dk-badge dk-badge--warning",
});

const LABELS = Object.freeze({
  spotify: SPOTIFY_LABELS,
  transcript: TRANSCRIPT_LABELS,
  website: WEBSITE_LABELS,
});

/** A state as a word first: "Public on Spotify", with a tone for done / waiting. */
export function readinessChip(documentRef, track, state) {
  const chip = element(documentRef, "span", `${TONES[state] || "dk-chip"} podcast-readiness`, LABELS[track][state] || state);
  chip.dataset.track = track;
  chip.dataset.state = state;
  return chip;
}

export function proofAnchor(documentRef, proof) {
  const anchor = element(documentRef, "a", "podcast-proof", proof.label);
  anchor.href = proof.url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.title = proof.url;
  anchor.dataset.proof = proof.id;
  return anchor;
}

/** The episode's links by name, the ones the hover summary shows. */
function linkChips(documentRef, episode) {
  const list = element(documentRef, "ul", "podcast-links");
  for (const kind of LINK_KINDS.filter((entry) => episode.links?.[entry.id])) {
    const item = element(documentRef, "li");
    const anchor = element(documentRef, "a", "podcast-link");
    anchor.href = episode.links[kind.id];
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.title = episode.links[kind.id];
    anchor.dataset.link = kind.id;
    anchor.append(icon(kind.icon, { size: 14 }), element(documentRef, "span", "", kind.label));
    item.append(anchor);
    list.append(item);
  }
  return list;
}

const hasEvidence = (episode) => Boolean(episode.publication && Object.keys(episode.publication).length);

/**
 * Where the episode is out, as the body of its Publication section: its
 * links, and for a published episode the links it lacks. An episode on its
 * way out shows its release slot, the Spotify schedule, what has been
 * verified so far and what the release still lacks. `shownDate` is the date
 * the record's head already states ("release" or "recording"), so it is not
 * said twice. `finalize` is the control that confirms a provisional slot.
 */
export function publicationBody(documentRef, episode, { shownDate = "", finalize = null } = {}) {
  const nodes = [];
  const published = episode.status === "published";
  const present = LINK_KINDS.filter((kind) => episode.links?.[kind.id]);
  // A cancelled episode with nothing out has no publication to show.
  if (episode.status === "cancelled" && !present.length && !hasEvidence(episode)) return nodes;
  if (present.length) nodes.push(linkChips(documentRef, episode));
  const missing = LINK_KINDS.filter((kind) => !episode.links?.[kind.id]);
  if (published && missing.length) {
    nodes.push(element(documentRef, "p", "dk-hint podcast-links-missing", `Missing: ${missing.map((kind) => kind.label).join(", ")}`));
  } else if (!present.length) {
    nodes.push(element(documentRef, "p", "dk-hint podcast-links-none", "No links yet. Add them with Edit once the episode is out."));
  }
  if (published) {
    // Proofs a chip already links (the Spotify episode, the page) are not repeated.
    const linked = new Set(Object.values(episode.links || {}));
    const proofs = proofLinks(episode).filter((entry) => !linked.has(entry.url)).map((entry) => proofAnchor(documentRef, entry));
    if (proofs.length) {
      const evidence = element(documentRef, "span", "podcast-publication__value");
      evidence.append(...proofs);
      nodes.push(recordLayout.facts([["Evidence", evidence]], { document: documentRef }));
    }
    return nodes;
  }
  if (episode.status === "cancelled" && !hasEvidence(episode)) return nodes;
  const readiness = readinessOf(episode);
  const publication = episode.publication || {};
  const value = (...children) => {
    const holder = element(documentRef, "span", "podcast-publication__value");
    holder.append(...children);
    return holder;
  };
  const proof = (id) => proofLinks(episode).filter((entry) => entry.id === id).map((entry) => proofAnchor(documentRef, entry));
  // The plan and the evidence are separate rows: an intended date claims
  // nothing about what Spotify actually has scheduled.
  const intended = shownDate === "release" ? "" : formatDate(episode.releaseDate);
  const slot = element(documentRef, "span", "podcast-release-slot", releaseAssignmentLabel(episode));
  slot.dataset.assignment = releaseAssignmentState(episode);
  const rows = [
    ["Intended release", intended ? element(documentRef, "span", "dk-mono", intended) : ""],
    ["Release slot", slot],
  ];
  // Before the recording nothing can be out: the evidence rows wait for it.
  const evidenced = episode.status !== "booked" || hasEvidence(episode);
  if (evidenced) {
    const time = formatPublicationTime(publication);
    rows.push(
      ["Spotify schedule", value(time ? element(documentRef, "span", "dk-mono", time) : element(documentRef, "span", "dk-hint", "Not recorded"), ...proof("schedule"))],
      ["Spotify", value(readinessChip(documentRef, "spotify", readiness.spotify), ...proof("spotify"))],
      ["Transcript", value(readinessChip(documentRef, "transcript", readiness.transcript), ...proof("transcript"))],
      ["Website", value(readinessChip(documentRef, "website", readiness.website), ...proof("website"), ...proof("observed"))],
    );
  }
  nodes.push(recordLayout.facts(rows, { document: documentRef }));
  const release = episode.release || { fullyScheduled: false, warnings: [] };
  // The warnings name what the release still lacks; the plain sentence stands
  // in only when there is none.
  if (evidenced && (release.fullyScheduled || !release.warnings?.length)) {
    const scheduled = element(
      documentRef,
      "p",
      "dk-hint podcast-release-scheduled",
      release.fullyScheduled
        ? "Fully scheduled: final slot with provider schedule proof on the same date."
        : "Not fully scheduled: a DataOps date alone needs provider schedule proof.",
    );
    scheduled.dataset.fullyScheduled = String(Boolean(release.fullyScheduled));
    nodes.push(scheduled);
  }
  if (release.warnings?.length || finalize) {
    const callout = element(documentRef, "div", "dk-callout dk-callout--warning podcast-release-warnings");
    const body = element(documentRef, "div", "dk-callout__body");
    for (const warning of release.warnings || []) {
      const line = element(documentRef, "p", "podcast-release-warning", warning.message);
      line.dataset.code = warning.code;
      body.append(line);
    }
    callout.append(body);
    if (finalize) {
      const controls = element(documentRef, "div", "dk-callout__actions");
      controls.append(finalize);
      callout.append(controls);
    }
    nodes.push(callout);
  }
  return nodes;
}

function checkbox(documentRef, name, labelText, checked) {
  const label = element(documentRef, "label", "dk-check podcast-check");
  const control = element(documentRef, "input");
  control.type = "checkbox";
  control.name = name;
  control.checked = Boolean(checked);
  label.append(control, element(documentRef, "span", "", labelText));
  return { label, control };
}

/** Controls for the edit form; `controls` maps form value names to inputs. */
export function publicationFormFields(documentRef, episode) {
  const initial = publicationFormValues(episode);
  const controls = {
    timezone: input(documentRef, "timezone", initial.timezone),
    audioScheduledLocal: input(documentRef, "audioScheduledLocal", initial.audioScheduledLocal, "datetime-local"),
    scheduleProofUrl: input(documentRef, "scheduleProofUrl", initial.scheduleProofUrl, "url"),
    spotifyUrl: input(documentRef, "spotifyUrl", initial.spotifyUrl, "url"),
    transcriptUrl: input(documentRef, "transcriptUrl", initial.transcriptUrl, "url"),
    websiteUrl: input(documentRef, "websiteUrl", initial.websiteUrl, "url"),
    websiteObservedUrl: input(documentRef, "websiteObservedUrl", initial.websiteObservedUrl, "url"),
  };
  controls.timezone.placeholder = "Europe/Berlin";
  controls.timezone.setAttribute("list", "podcast-timezones");
  for (const name of ["scheduleProofUrl", "spotifyUrl", "transcriptUrl", "websiteUrl", "websiteObservedUrl"]) {
    controls[name].placeholder = "https://";
  }
  const spotify = checkbox(documentRef, "spotifyVerified", "I played the public Spotify episode and it works", initial.spotifyVerified);
  const transcript = checkbox(documentRef, "transcriptReviewed", "Transcript reviewed", initial.transcriptReviewed);
  controls.spotifyVerified = spotify.control;
  controls.transcriptReviewed = transcript.control;

  const fieldset = element(documentRef, "fieldset", "podcast-form-publication");
  fieldset.append(
    element(documentRef, "legend", "dk-label", "Publication evidence"),
    element(documentRef, "p", "dk-hint", "Record only what you saw. The intended release date above is a plan; nothing here is inferred from it."),
  );
  const when = element(documentRef, "div", "podcast-form-pair");
  when.append(
    field(documentRef, "Spotify scheduled for", controls.audioScheduledLocal, "As shown in Spotify. Scheduled is not public."),
    field(documentRef, "Timezone", controls.timezone, "IANA name; the time is read in it."),
  );
  const zones = element(documentRef, "datalist");
  zones.id = "podcast-timezones";
  for (const zone of ["Europe/Berlin", "Europe/London", "UTC", "America/New_York", "America/Los_Angeles"]) {
    const option = element(documentRef, "option");
    option.value = zone;
    zones.append(option);
  }
  fieldset.append(
    when,
    zones,
    field(documentRef, "Spotify schedule proof link (optional)", controls.scheduleProofUrl),
    spotify.label,
    field(documentRef, "Public Spotify episode link", controls.spotifyUrl, "https://open.spotify.com/episode/…"),
    transcript.label,
    field(documentRef, "Transcript review proof link", controls.transcriptUrl, "Required to record the review."),
    field(documentRef, "Website release link", controls.websiteUrl),
    field(documentRef, "Website already live (historical)", controls.websiteObservedUrl, "Records a page you saw live."),
  );
  return { fieldset, controls };
}

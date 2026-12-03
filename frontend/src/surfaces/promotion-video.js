/**
 * A short video (channel `alexey-shorts`) in focus on the Content queue: the
 * desk promotion.js shows in place of createUnitDetail for these units.
 *
 *   const { body, foot, tabs } = createVideoDetail(documentRef, { unit, viewer, ui, actions, api });
 *
 * tabs  TikTok | Instagram | YouTube Shorts, logos only (keys 1/2/3).
 * body  The phone-frame replica of the active platform playing the real
 *       video (promotion-video-card.js), or, while there is no video, a calm
 *       drop zone with a progress bar. Beside it: the video's facts, the
 *       caption that platform shows, and the manual publishing steps
 *       (Download video, Copy caption, Mark published with the post's link).
 *       Under it, only when something is wrong, the platform's checks.
 *       Editing swaps the side panel for the three caption fields; the phone
 *       follows as you type.
 * foot  Approve (needs the video), Request changes, Edit, Reject, Skip; in
 *       edit mode Save and approve / Save / Cancel.
 *
 * actions (from promotion.js): approve, reject, requestChanges, save, skip,
 *   repaint, reload. `api(path, options)` calls /api/promotion.
 *
 * Uploading: the browser PUTs the file straight to S3 with a presigned URL
 * (the API Lambda takes ~6 MB at most), after reading the duration, the
 * size and a poster frame from it with a <video> and a canvas. Progress
 * lives here, per unit, so a repaint mid-upload keeps the bar.
 */
import { platformLogo } from "./promotion-preview.js";
import { el, hasUnitCopy, needsReview } from "./promotion-unit-card.js";
import {
  LIMITS, SHORT_PLATFORMS, captionFor, captionSections, clock, composeCaptions, createPhone, videoChecks, videoIcon,
} from "./promotion-video-card.js";

export { isShortVideo, shortExcerpt } from "./promotion-video-card.js";

export const VIDEO_TYPES = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" };
export const MAX_VIDEO_BYTES = 1024 ** 3;
const APPROVABLE = ["draft", "rejected", "changes-requested"];
const REQUESTABLE = ["draft", "approved", "scheduled"];
const PUBLISHABLE = ["approved", "scheduled", "published"];
const QUICK_PHRASES = ["Shorter caption", "Better hook in the first second", "Wrong date or link", "Add a title for YouTube", "Sounds AI-written"];

/** Signed playback links per unit and video, refreshed before they expire. */
const mediaCache = new Map();
/** Uploads in flight per unit: { name, phase, loaded, total, error }. */
const uploads = new Map();

export function resetVideoStateForTests() {
  mediaCache.clear();
  uploads.clear();
}

/** The video's MIME type from the file, or null when it is not mp4, mov or webm. */
export function videoType(file) {
  const type = String(file?.type || "").toLowerCase();
  if (Object.values(VIDEO_TYPES).includes(type)) return type;
  const ext = String(file?.name || "").toLowerCase().split(".").pop();
  return VIDEO_TYPES[ext] || null;
}

const megabytes = (bytes) => `${(Number(bytes || 0) / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 0 : 1)} MB`;

// ---------- browser plumbing (replaceable in tests) ----------

/** Duration, size and a JPEG poster frame, read in the browser; {} when it cannot decode the file. */
export function captureVideoMeta(file, { documentRef = globalThis.document, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const url = globalThis.URL?.createObjectURL?.(file);
    if (!url || !documentRef?.createElement) {
      resolve({});
      return;
    }
    const video = documentRef.createElement("video");
    const meta = {};
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      globalThis.URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = globalThis.setTimeout(() => done(meta), timeoutMs);
    video.muted = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.addEventListener("error", () => done(meta));
    video.addEventListener("loadedmetadata", () => {
      if (Number.isFinite(video.duration)) meta.durationSec = Math.round(video.duration * 100) / 100;
      if (video.videoWidth && video.videoHeight) {
        meta.width = video.videoWidth;
        meta.height = video.videoHeight;
      }
      video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
    });
    video.addEventListener("seeked", () => {
      try {
        const scale = Math.min(1, 540 / (video.videoWidth || 540));
        const canvas = documentRef.createElement("canvas");
        canvas.width = Math.round((video.videoWidth || 540) * scale);
        canvas.height = Math.round((video.videoHeight || 960) * scale);
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => done(blob ? { ...meta, poster: blob } : meta), "image/jpeg", 0.82);
      } catch {
        done(meta);
      }
    });
    video.src = url;
  });
}

/** PUT a body to a presigned URL, reporting upload progress. */
export function putWithProgress(url, body, headers, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const xhr = new globalThis.XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers || {})) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`storage answered ${xhr.status}`)));
    xhr.onerror = () => reject(new Error("the storage bucket refused the upload (network or CORS)"));
    xhr.send(body);
  });
}

const BROWSER = { capture: captureVideoMeta, put: putWithProgress };

/**
 * Upload `file` as the video of `unit` and attach it: poster first (best
 * effort), then the video with progress, then PUT media. Calls `onChange`
 * after every progress step so the desk can redraw the bar.
 */
export async function uploadVideo(unit, file, { api, onChange = () => {}, deps = BROWSER } = {}) {
  const contentType = videoType(file);
  const state = { name: file?.name || "video", phase: "reading", loaded: 0, total: file?.size || 0, error: "" };
  uploads.set(unit.id, state);
  const step = (patch) => {
    Object.assign(state, patch);
    onChange(state);
  };
  try {
    if (!contentType) throw new Error("Choose an MP4, MOV or WebM video");
    if (!file.size) throw new Error("That file is empty");
    if (file.size > MAX_VIDEO_BYTES) throw new Error(`That file is ${megabytes(file.size)}; the limit is 1 GB`);
    step({ phase: "reading" });
    const meta = await deps.capture(file);
    const path = `/units/${encodeURIComponent(unit.id)}`;
    const slot = (payload) => api(`${path}/media/upload-url`, { method: "POST", body: JSON.stringify(payload) });
    let posterKey;
    if (meta.poster) {
      try {
        const poster = await slot({ kind: "poster", name: "poster.jpg", contentType: "image/jpeg", size: meta.poster.size });
        await deps.put(poster.url, meta.poster, poster.headers);
        posterKey = poster.key;
      } catch {
        // A poster is a nicety: the video goes up without one.
      }
    }
    step({ phase: "uploading" });
    const target = await slot({ kind: "video", name: file.name, contentType, size: file.size });
    await deps.put(target.url, file, target.headers, (loaded, total) => step({ loaded, total }));
    step({ phase: "attaching", loaded: file.size });
    const { poster: _poster, ...facts } = meta;
    const saved = await api(`${path}/media`, {
      method: "PUT",
      body: JSON.stringify({ key: target.key, name: file.name, contentType, size: file.size, ...facts, ...(posterKey ? { posterKey } : {}), version: unit.version }),
    });
    uploads.delete(unit.id);
    onChange(null);
    return saved?.unit || null;
  } catch (caught) {
    step({ phase: "failed", error: caught?.message || "The upload failed" });
    return null;
  }
}

/** The signed playback links for this unit's video: cached, fetched once, then a repaint. */
function playback(unit, api, repaint) {
  const media = unit.media;
  if (!media || !api) return null;
  const key = `${unit.id}|${media.key}`;
  const cached = mediaCache.get(key);
  if (cached?.links && cached.until > Date.now()) return cached.links;
  if (cached?.loading) return null;
  mediaCache.set(key, { loading: true });
  api(`/units/${encodeURIComponent(unit.id)}/media`)
    .then((links) => {
      mediaCache.set(key, { links, until: Date.now() + Math.max(60, (links?.expiresIn || 600) - 120) * 1000 });
      repaint();
    })
    .catch(() => mediaCache.set(key, { links: null, until: Date.now() + 30000 }));
  return null;
}

/** One quiet line for a short that is not waiting on Alexey. */
function stateText(unit) {
  const done = SHORT_PLATFORMS.filter(([kind]) => unit.publishedUrls?.[kind]).length;
  if (unit.status === "published") return ["neutral", "Published on TikTok, Instagram and YouTube."];
  if (unit.status === "changes-requested") return ["neutral", "With Mira. She rewrites it on her next run."];
  if (unit.blockedBy) return ["danger", `Blocked: ${unit.blockedBy}`];
  if (unit.status === "draft" && !hasUnitCopy(unit)) return ["neutral", "Mira hasn't written the captions yet."];
  if (PUBLISHABLE.includes(unit.status)) {
    return ["info", done ? `Approved. Published on ${done} of 3; post the rest by hand.` : "Approved. Post it by hand on each platform, then mark it published."];
  }
  if (unit.status === "rejected") return ["danger", "Rejected. It will not go out."];
  return null;
}

export function createVideoDetail(documentRef, { unit, viewer, ui, actions, api }) {
  const owner = Boolean(viewer?.owner);
  const platform = SHORT_PLATFORMS.some(([kind]) => kind === ui.platform[unit.id]) ? ui.platform[unit.id] : "tiktok";
  const editing = ui.editing === unit.id;
  const media = unit.media || null;
  const upload = uploads.get(unit.id) || null;
  const copy = hasUnitCopy(unit);
  if (editing) ui.draft ||= captionSections(unit.body);
  const sections = editing ? ui.draft : captionSections(unit.body);

  const button = (label, className, act, key, onClick) => {
    const node = el(documentRef, "button", `dk-button ${className}`, label);
    node.type = "button";
    node.dataset.act = act;
    if (key) node.title = `${label} (${key})`;
    node.addEventListener("click", onClick);
    return node;
  };

  // ---------- tabs ----------
  const tabs = el(documentRef, "div", "promo-desk__tools");
  const tablist = el(documentRef, "div", "dk-tabs dk-tabs--sm promo-desk__tabs");
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "Platform");
  SHORT_PLATFORMS.forEach(([kind, label], index) => {
    const tab = el(documentRef, "button", "dk-tab promo-desk__tab");
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-label", label);
    tab.title = `${label} (${index + 1})`;
    tab.dataset.plat = kind;
    tab.setAttribute("aria-selected", String(kind === platform));
    tab.append(platformLogo(documentRef, kind));
    tab.addEventListener("click", () => {
      ui.platform[unit.id] = kind;
      actions.repaint();
    });
    tablist.append(tab);
  });
  tabs.append(tablist);

  // ---------- body ----------
  const body = el(documentRef, "div", "promo-desk promo-video");
  body.dataset.unitId = unit.id;
  const what = el(documentRef, "p", "promo-desk__what promo-video__what", "Short video · TikTok, Instagram Reels, YouTube Shorts · Alexey");
  body.append(what);
  const state = needsReview(unit) ? null : stateText(unit);
  if (state) {
    const line = el(documentRef, "p", "promo-desk__state promo-video__state");
    line.append(el(documentRef, "span", `dk-dot dk-dot--${state[0]}`), state[1]);
    if (owner && unit.blockedBy) {
      const clear = el(documentRef, "button", "dk-button dk-button--sm dk-button--secondary", "Clear blocker");
      clear.type = "button";
      clear.dataset.act = "clear-blocker";
      clear.addEventListener("click", () => actions.clearBlocker(unit));
      line.append(clear);
    }
    body.append(line);
  }

  const row = el(documentRef, "div", "promo-video__row");
  const startUpload = (file) => {
    if (!file || !api) return;
    void uploadVideo(unit, file, {
      api,
      onChange: (progress) => {
        if (progress && progress.phase === "uploading" && paintProgress(progress)) return;
        if (progress) actions.repaint();
        else actions.reload();
      },
    });
  };

  // The phone, or the drop zone while there is no video.
  const links = playback(unit, api, () => actions.repaint());
  if (media && !upload) {
    const phone = createPhone(documentRef, unit, { platform, src: links?.url || "", poster: links?.posterUrl || "", sections });
    row.append(phone);
  } else {
    row.append(dropZone());
  }

  const side = el(documentRef, "div", "promo-video__side");
  if (editing) side.append(captionEditor());
  else side.append(...sidePanel());
  row.append(side);
  body.append(row);

  if (!editing) {
    const checks = videoChecks(unit, platform);
    if (checks.length) {
      const notes = el(documentRef, "div", "promo-desk__notes promo-video__notes");
      const note = el(documentRef, "div", "promo-count-note");
      checks.forEach((check, index) => {
        if (index) note.append(el(documentRef, "span", "promo-count-note__sep", " · "));
        note.append(el(documentRef, "span", check.tone === "over" ? "is-over" : "is-warn", check.text));
      });
      notes.append(note);
      body.append(notes);
    }
  }

  function paintProgress(progress) {
    const zone = documentRef.querySelector?.(`.promo-vdrop[data-unit-id="${unit.id}"]`);
    const bar = zone?.querySelector(".promo-vdrop__fill");
    const text = zone?.querySelector(".promo-vdrop__amount");
    if (!bar || !text || zone.dataset.phase !== "uploading") return false;
    const share = progress.total ? progress.loaded / progress.total : 0;
    bar.style.width = `${Math.round(share * 100)}%`;
    text.textContent = `${Math.round(share * 100)}% · ${megabytes(progress.loaded)} of ${megabytes(progress.total)}`;
    return true;
  }

  function filePicker(label, className) {
    const wrap = el(documentRef, "label", `dk-button ${className}`);
    const input = el(documentRef, "input", "dk-visually-hidden");
    input.type = "file";
    input.accept = "video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v";
    input.dataset.act = "choose-video";
    input.addEventListener("change", () => startUpload(input.files?.[0]));
    wrap.append(input, documentRef.createTextNode(label));
    return wrap;
  }

  function dropZone() {
    const zone = el(documentRef, "div", "promo-vdrop");
    zone.dataset.unitId = unit.id;
    zone.dataset.phase = upload?.phase || "idle";
    if (upload && upload.phase !== "failed") {
      zone.append(videoIcon(documentRef, "play", "promo-vdrop__icon"));
      zone.append(el(documentRef, "p", "promo-vdrop__title", upload.name));
      const words = { reading: "Reading the video…", uploading: "Uploading…", attaching: "Attaching it…" };
      const share = upload.total ? upload.loaded / upload.total : 0;
      const track = el(documentRef, "div", "promo-vdrop__bar");
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", "Upload progress");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", "100");
      track.setAttribute("aria-valuenow", String(Math.round(share * 100)));
      const fill = el(documentRef, "span", "promo-vdrop__fill");
      fill.style.width = `${Math.round(share * 100)}%`;
      track.append(fill);
      zone.append(
        el(documentRef, "p", "promo-vdrop__hint", words[upload.phase] || ""),
        track,
        el(documentRef, "p", "promo-vdrop__amount dk-mono", upload.phase === "uploading"
          ? `${Math.round(share * 100)}% · ${megabytes(upload.loaded)} of ${megabytes(upload.total)}`
          : megabytes(upload.total)),
      );
      return zone;
    }
    zone.append(videoIcon(documentRef, "play", "promo-vdrop__icon"), el(documentRef, "p", "promo-vdrop__title", "Drop a video or choose a file"));
    zone.append(el(documentRef, "p", "promo-vdrop__hint", "MP4, MOV or WebM, up to 1 GB"));
    if (upload?.phase === "failed") {
      const error = el(documentRef, "p", "dk-callout dk-callout--danger promo-vdrop__error", `Upload failed: ${upload.error}`);
      error.setAttribute("role", "alert");
      zone.append(error);
    }
    zone.append(filePicker(upload?.phase === "failed" ? "Try another file" : "Choose a file", "dk-button--secondary"));
    zone.addEventListener("dragover", (event) => {
      event.preventDefault?.();
      zone.classList.add("is-over");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("is-over"));
    zone.addEventListener("drop", (event) => {
      event.preventDefault?.();
      zone.classList.remove("is-over");
      startUpload(event.dataTransfer?.files?.[0]);
    });
    return zone;
  }

  function section(title) {
    const box = el(documentRef, "section", "promo-video__section");
    box.append(el(documentRef, "h3", "promo-video__heading", title));
    return box;
  }

  function copyButton(text, label = "Copy caption") {
    const copyIt = el(documentRef, "button", "dk-button dk-button--sm dk-button--secondary", label);
    copyIt.type = "button";
    copyIt.dataset.act = "copy-caption";
    copyIt.disabled = !text;
    copyIt.addEventListener("click", async () => {
      try {
        await globalThis.navigator?.clipboard?.writeText(text);
        copyIt.textContent = "Copied";
      } catch {
        copyIt.textContent = "Copy failed";
      }
    });
    return copyIt;
  }

  function sidePanel() {
    const parts = [];
    const label = SHORT_PLATFORMS.find(([kind]) => kind === platform)[1];
    if (media) {
      const box = section("Video");
      box.append(el(documentRef, "p", "promo-video__file", media.name));
      const facts = [media.durationSec ? clock(media.durationSec) : "", media.width && media.height ? `${media.width}×${media.height}` : "", megabytes(media.size)]
        .filter(Boolean).join(" · ");
      box.append(el(documentRef, "p", "promo-video__facts dk-mono", facts));
      const tools = el(documentRef, "div", "promo-video__tools");
      if (links?.downloadUrl) {
        const download = el(documentRef, "a", "dk-button dk-button--sm dk-button--secondary", "Download video");
        download.href = links.downloadUrl;
        download.dataset.act = "download-video";
        download.setAttribute("download", media.name);
        tools.append(download);
      }
      if (unit.status !== "published") tools.append(filePicker("Replace video", "dk-button--sm promo-desk__reject"));
      box.append(tools);
      parts.push(box);
    }

    const captionBox = section(platform === "youtube" ? "Title and description on YouTube" : `Caption on ${label.replace(" Reels", "")}`);
    if (platform === "youtube") {
      captionBox.append(el(documentRef, "p", "promo-video__title-line", sections.youtube.title || "No title yet"));
      if (sections.youtube.description) captionBox.append(el(documentRef, "p", "promo-video__caption", sections.youtube.description));
    } else {
      captionBox.append(el(documentRef, "p", "promo-video__caption", sections[platform] || "No caption yet"));
    }
    const shown = platform === "youtube" ? [sections.youtube.title, sections.youtube.description].filter(Boolean).join("\n\n") : sections[platform];
    const captionTools = el(documentRef, "div", "promo-video__tools");
    captionTools.append(copyButton(shown, platform === "youtube" ? "Copy title and description" : "Copy caption"));
    captionBox.append(captionTools);
    parts.push(captionBox);

    if (media && PUBLISHABLE.includes(unit.status)) parts.push(publishBox(label));
    return parts;
  }

  function publishBox(label) {
    const short = label.replace(" Reels", "").replace(" Shorts", "");
    const box = section(`Publish on ${short}`);
    const url = unit.publishedUrls?.[platform];
    const post = (value) => api(`/units/${encodeURIComponent(unit.id)}/published`, {
      method: "POST",
      body: JSON.stringify({ platform, url: value, version: unit.version }),
    });
    if (url) {
      const line = el(documentRef, "p", "promo-video__published");
      line.append(el(documentRef, "span", "dk-dot dk-dot--success"), "Published · ");
      const open = el(documentRef, "a", "promo-video__link", url.replace(/^https?:\/\/(www\.)?/, ""));
      open.href = url;
      open.target = "_blank";
      open.rel = "noopener";
      line.append(open);
      const clear = el(documentRef, "button", "promo-desk__restore", "Clear");
      clear.type = "button";
      clear.dataset.act = "clear-published";
      clear.addEventListener("click", async () => {
        await post("");
        actions.reload();
      });
      line.append(" · ", clear);
      box.append(line);
      return box;
    }
    box.append(el(documentRef, "p", "promo-video__steps", `Download the video, post it on ${short} with the caption above, then paste the link here.`));
    const form = el(documentRef, "form", "promo-video__mark");
    const input = el(documentRef, "input", "dk-input");
    input.type = "url";
    input.placeholder = `Link to the ${short} post`;
    input.setAttribute("aria-label", `Link to the ${short} post`);
    input.dataset.act = "published-url";
    input.addEventListener("keydown", (event) => event.stopPropagation?.());
    const error = el(documentRef, "p", "promo-video__error");
    error.hidden = true;
    const submit = el(documentRef, "button", "dk-button dk-button--sm dk-button--primary", "Mark published");
    submit.type = "submit";
    submit.dataset.act = "mark-published";
    form.addEventListener("submit", async (event) => {
      event.preventDefault?.();
      const value = String(input.value || "").trim();
      if (!/^https?:\/\/\S+$/i.test(value)) {
        error.textContent = "Paste the full link to the post (https://…)";
        error.hidden = false;
        return;
      }
      try {
        await post(value);
        actions.reload();
      } catch (caught) {
        error.textContent = caught?.message || "Could not save the link";
        error.hidden = false;
      }
    });
    form.append(input, submit);
    box.append(form, error);
    return box;
  }

  // Editing: the three caption fields; the phone shows the active one live.
  function captionEditor() {
    const form = el(documentRef, "div", "promo-video__editor");
    const field = (kind, key, labelText, limit, multiline = true) => {
      const wrap = el(documentRef, "label", "promo-video__field");
      const head = el(documentRef, "span", "promo-video__field-head");
      const counter = el(documentRef, "span", "promo-video__count dk-mono");
      head.append(el(documentRef, "span", "dk-label", labelText), counter);
      const input = el(documentRef, multiline ? "textarea" : "input", multiline ? "dk-textarea" : "dk-input");
      if (multiline) input.rows = kind === "youtube" ? 3 : 4;
      const read = () => (kind === "youtube" ? ui.draft.youtube[key] : ui.draft[kind]) || "";
      input.value = read();
      input.dataset.field = `${kind}${key ? `-${key}` : ""}`;
      const recount = () => {
        const n = Array.from(input.value).length;
        counter.textContent = `${n.toLocaleString("en")} / ${limit.toLocaleString("en")}`;
        counter.classList.toggle("is-over", n > limit);
      };
      recount();
      input.addEventListener("input", () => {
        if (kind === "youtube") ui.draft.youtube[key] = input.value;
        else ui.draft[kind] = input.value;
        recount();
        const text = documentRef.querySelector?.(`.promo-video[data-unit-id="${unit.id}"] .promo-phone[data-platform="${kind}"] .promo-phone__caption-text`);
        if (text) text.textContent = captionFor(ui.draft, kind);
      });
      input.addEventListener("focus", () => {
        if (platform !== kind) {
          ui.platform[unit.id] = kind;
          ui.focusField = input.dataset.field;
          actions.repaint();
        }
      });
      input.addEventListener("keydown", (event) => {
        event.stopPropagation?.();
        if (event.key === "Escape") cancelEdit();
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save(owner && needsReview(unit));
      });
      if (ui.focusField === input.dataset.field) {
        ui.focusField = null;
        globalThis.setTimeout?.(() => input.focus?.(), 0);
      }
      wrap.append(head, input);
      return wrap;
    };
    form.append(
      field("tiktok", "", "TikTok caption", LIMITS.tiktok.caption),
      field("instagram", "", "Instagram caption", LIMITS.instagram.caption),
      field("youtube", "title", "YouTube title", LIMITS.youtube.title, false),
      field("youtube", "description", "YouTube description", LIMITS.youtube.description),
    );
    return form;
  }

  function cancelEdit() {
    ui.editing = null;
    ui.draft = null;
    actions.repaint();
  }

  function save(approve) {
    actions.save(unit, composeCaptions(ui.draft), { approve: approve && Boolean(media) });
  }

  // ---------- the bar ----------
  function requestBar(bar) {
    bar.classList?.add("promo-desk__bar--request");
    const text = el(documentRef, "textarea", "dk-textarea promo-desk__ask");
    text.rows = 1;
    text.placeholder = "What should Mira change?";
    text.setAttribute("aria-label", "What should Mira change?");
    text.value = ui.requestText || "";
    text.addEventListener("input", () => {
      ui.requestText = text.value;
    });
    const send = () => {
      if (text.value.trim()) actions.requestChanges(unit, text.value.trim());
      else text.focus();
    };
    const cancel = () => {
      ui.requesting = null;
      ui.requestText = "";
      actions.repaint();
    };
    text.addEventListener("keydown", (event) => {
      event.stopPropagation?.();
      if (event.key === "Escape") cancel();
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault?.();
        send();
      }
    });
    const quick = el(documentRef, "div", "promo-desk__quick");
    for (const phrase of QUICK_PHRASES) {
      const add = el(documentRef, "button", "promo-desk__phrase", phrase);
      add.type = "button";
      add.addEventListener("click", () => {
        text.value = `${text.value ? text.value.replace(/\s*$/, " ") : ""}${phrase}.`;
        ui.requestText = text.value;
        text.focus();
      });
      quick.append(add);
    }
    const askRow = el(documentRef, "div", "promo-desk__askrow");
    askRow.append(text, button("Send for review", "dk-button--primary", "send-request", "↵", send), button("Cancel", "dk-button--secondary", "cancel-request", "Esc", cancel));
    bar.append(quick, askRow);
    globalThis.setTimeout?.(() => text.focus?.({ preventScroll: true }), 0);
    return bar;
  }

  function footBar() {
    const bar = el(documentRef, "div", "promo-desk__bar");
    if (ui.requesting === unit.id && !editing && copy) return requestBar(bar);
    if (editing) {
      const review = owner && needsReview(unit) && Boolean(media);
      if (review) bar.append(button("Save and approve", "dk-button--primary", "save-approve", "⌘↵", () => save(true)));
      bar.append(
        button("Save", review ? "dk-button--secondary" : "dk-button--primary", "save", review ? null : "⌘↵", () => save(false)),
        button("Cancel", "dk-button--secondary", "cancel-edit", "Esc", cancelEdit),
      );
      return bar;
    }
    // Back to the post acted on last, in the same place as on every other post.
    const back = el(documentRef, "button", "dk-button promo-desk__reject promo-desk__back");
    back.type = "button";
    back.dataset.act = "back";
    back.title = "Back to the last post (Z)";
    back.append(videoIcon(documentRef, "chevronLeft", "promo-desk__back-icon"), "Back");
    back.disabled = !actions.canGoBack?.();
    back.addEventListener("click", () => actions.back());
    bar.append(back);
    if (owner && APPROVABLE.includes(unit.status) && copy) {
      const approve = button("Approve", "dk-button--primary", "approve", "A", () => actions.approve(unit));
      if (!media) {
        approve.disabled = true;
        approve.title = "Attach the video first";
      }
      bar.append(approve);
    }
    if (owner && REQUESTABLE.includes(unit.status) && copy) {
      const request = button("Request changes", "dk-button--secondary", "request", "R", () => {
        ui.requesting = ui.requesting === unit.id ? null : unit.id;
        actions.repaint();
      });
      request.setAttribute("aria-expanded", String(ui.requesting === unit.id));
      bar.append(request);
    }
    if (unit.status !== "published") {
      bar.append(button(copy ? "Edit captions" : "Write captions", "dk-button--secondary", "edit", "E", () => {
        ui.editing = unit.id;
        ui.requesting = null;
        ui.draft = captionSections(unit.body);
        actions.repaint();
      }));
    }
    if (owner && unit.status === "draft") bar.append(button("Reject", "promo-desk__reject", "reject", "X", () => actions.reject(unit)));
    bar.append(button("Skip", "promo-desk__reject", "skip", "J", () => actions.skip(unit)));
    return bar;
  }

  return { body, foot: footBar(), tabs };
}

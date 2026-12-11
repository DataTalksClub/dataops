/**
 * Short videos (channel `alexey-shorts`) on the Content queue: the caption
 * text model and the phone-frame replicas. promotion-video.js builds the
 * desk around them.
 *
 *   SHORT_PLATFORMS            [[kind, label], ...] for 'tiktok' | 'instagram' | 'youtube'
 *   isShortVideo(unit)         true for a unit on alexey-shorts
 *   captionSections(body)      { tiktok, instagram, youtube: { title, description }, hasSections }
 *   composeCaptions(sections)  the body Save writes: "TikTok" / "Instagram" / "YouTube" sections
 *   captionFor(sections, kind) the text that platform shows under the video
 *   shortExcerpt(unit)         one line for the queue row
 *   videoChecks(unit, kind)    [{ text, tone: 'warn' | 'over' }]: duration, aspect and caption limits
 *   createPhone(doc, unit, { platform, src, poster, sections })
 *     -> `div.promo-phone[data-platform]`: a vertical phone frame playing the
 *     video (muted, starts on hover or click) under that platform's own
 *     chrome: TikTok's right rail and caption, the Reels UI, the Shorts UI.
 *     Body text is only ever inserted as text nodes.
 */
import { AVATAR_ALEXEY } from "./promotion-avatars.js";

export const SHORTS_CHANNEL = "alexey-shorts";
export const DTC_SHORTS_CHANNEL = "dtc-shorts";
export const SHORTS_CHANNELS = [SHORTS_CHANNEL, DTC_SHORTS_CHANNEL];
export const SHORT_PLATFORMS = [["tiktok", "TikTok"], ["instagram", "Instagram Reels"], ["youtube", "YouTube Shorts"]];

/** Platform limits (Dec 2026): video length in seconds and caption characters. */
export const LIMITS = {
  tiktok: { maxSec: 600, caption: 2200 },
  instagram: { reachSec: 90, maxSec: 180, caption: 2200 },
  youtube: { classicSec: 60, maxSec: 180, title: 100, description: 5000 },
};

export const isShortVideo = (unit) => SHORTS_CHANNELS.includes(unit?.channel);

const HEADINGS = {
  tiktok: "tiktok",
  instagram: "instagram",
  "instagram reels": "instagram",
  reels: "instagram",
  youtube: "youtube",
  "youtube shorts": "youtube",
  shorts: "youtube",
};
const HEADING = /^(tiktok|instagram reels|instagram|reels|youtube shorts|youtube|shorts)\s*:?\s*$/i;
const TITLE_LINE = /^title\s*:\s*(.*)$/i;

/**
 * The caption per platform. A body without any platform heading is one
 * caption for all three; a platform the body leaves out shows the first
 * caption it has. YouTube's section opens with a "Title: …" line.
 */
export function captionSections(body) {
  const text = String(body ?? "");
  const found = {};
  let current = null;
  for (const line of text.split("\n")) {
    const match = HEADING.exec(line.trim());
    if (match) {
      current = HEADINGS[match[1].toLowerCase()];
      found[current] = [];
    } else if (current) {
      found[current].push(line);
    }
  }
  const hasSections = Object.keys(found).length > 0;
  const tidy = (lines) => (lines || []).join("\n").trim();
  let title = "";
  let description = tidy(found.youtube);
  const titleMatch = TITLE_LINE.exec(description.split("\n")[0] || "");
  if (titleMatch) {
    title = titleMatch[1].trim();
    description = description.split("\n").slice(1).join("\n").trim();
  }
  const whole = hasSections ? "" : text.trim();
  const fallback = tidy(found.tiktok) || tidy(found.instagram) || description || whole;
  return {
    tiktok: tidy(found.tiktok) || fallback,
    instagram: tidy(found.instagram) || fallback,
    youtube: { title, description: found.youtube ? description : fallback },
    hasSections,
  };
}

/** The body Save writes, in the sections Mira writes. */
export function composeCaptions({ tiktok = "", instagram = "", youtube = {} }) {
  const yt = [youtube.title ? `Title: ${youtube.title.trim()}` : "", String(youtube.description || "").trim()].filter(Boolean).join("\n");
  return [["TikTok", tiktok], ["Instagram", instagram], ["YouTube", yt]]
    .map(([heading, value]) => `${heading}\n${String(value).trim()}`)
    .join("\n\n");
}

export function captionFor(sections, kind) {
  if (kind === "youtube") return sections.youtube.title || sections.youtube.description;
  return sections[kind] || "";
}

export function shortExcerpt(unit, max = 160) {
  const sections = captionSections(unit?.body);
  const text = String(sections.tiktok || sections.youtube.title || unit?.title || "").replace(/\s*\n+\s*/g, " ").trim();
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/** "0:42", "1:05:09". */
export function clock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const count = (text) => Array.from(String(text || "")).length;
const PLACEHOLDER = /\[[A-Z0-9_ -]+\]|\{\{[^}]+\}\}/g;

/**
 * What would hold this short back on `kind`, in the platform's own terms:
 * the video's length, its shape (9:16) and the caption limits.
 */
export function videoChecks(unit, kind) {
  const media = unit?.media || null;
  const sections = captionSections(unit?.body);
  const checks = [];
  const sec = Number(media?.durationSec) || 0;
  if (sec) {
    if (kind === "tiktok" && sec > LIMITS.tiktok.maxSec) checks.push({ tone: "over", text: `${clock(sec)} long: TikTok uploads stop at 10:00` });
    if (kind === "instagram" && sec > LIMITS.instagram.maxSec) checks.push({ tone: "over", text: `${clock(sec)} long: Reels stop at 3:00` });
    else if (kind === "instagram" && sec > LIMITS.instagram.reachSec) checks.push({ tone: "warn", text: `${clock(sec)} long: Reels over 1:30 reach fewer people` });
    if (kind === "youtube" && sec > LIMITS.youtube.maxSec) checks.push({ tone: "over", text: `${clock(sec)} long: Shorts stop at 3:00, this would be a regular video` });
    else if (kind === "youtube" && sec > LIMITS.youtube.classicSec) {
      checks.push({ tone: "warn", text: `${clock(sec)} long: over 1:00, some Shorts surfaces still cut at 60 seconds` });
    }
  }
  const width = Number(media?.width) || 0;
  const height = Number(media?.height) || 0;
  if (width && height && Math.abs(width / height - 9 / 16) > 0.02) {
    checks.push({ tone: width > height ? "over" : "warn", text: `${width}×${height} is not 9:16: it will be cropped or letterboxed` });
  }
  if (kind === "youtube") {
    const title = sections.youtube.title;
    if (!title) checks.push({ tone: "warn", text: "No YouTube title: add a “Title:” line to the YouTube section" });
    else if (count(title) > LIMITS.youtube.title) checks.push({ tone: "over", text: `Title ${count(title)} / ${LIMITS.youtube.title}` });
    if (count(sections.youtube.description) > LIMITS.youtube.description) {
      checks.push({ tone: "over", text: `Description ${count(sections.youtube.description).toLocaleString("en")} / 5,000` });
    }
  } else {
    const caption = sections[kind];
    const limit = LIMITS[kind].caption;
    if (count(caption) > limit) checks.push({ tone: "over", text: `Caption ${count(caption).toLocaleString("en")} / ${limit.toLocaleString("en")}` });
  }
  const placeholders = [...new Set(captionFor(sections, kind).match(PLACEHOLDER) || [])];
  if (kind === "youtube") placeholders.push(...new Set((sections.youtube.description.match(PLACEHOLDER) || []).filter((p) => !placeholders.includes(p))));
  if (placeholders.length) checks.push({ tone: "warn", text: `Fill before it goes out: ${placeholders.join(", ")}` });
  return checks;
}

// ---------------------------------------------------------------------------
// The phone frame
// ---------------------------------------------------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Icon shapes on a 24-unit grid, drawn in currentColor (white over the video). */
const ICONS = {
  heart: [["path", { d: "M12 20.5S3.5 15.3 3.5 9.3A4.6 4.6 0 0 1 12 6.7a4.6 4.6 0 0 1 8.5 2.6c0 6-8.5 11.2-8.5 11.2z", fill: "currentColor" }]],
  heartLine: [["path", { d: "M12 20.5S3.5 15.3 3.5 9.3A4.6 4.6 0 0 1 12 6.7a4.6 4.6 0 0 1 8.5 2.6c0 6-8.5 11.2-8.5 11.2z" }]],
  bubble: [["path", { d: "M12 3.5c-5 0-9 3.4-9 7.7 0 2.3 1.2 4.4 3.1 5.8L5.4 20.5l4.1-2c.8.2 1.6.3 2.5.3 5 0 9-3.4 9-7.6S17 3.5 12 3.5z", fill: "currentColor" }]],
  bubbleLine: [["path", { d: "M20.5 12a8.5 8.5 0 1 1-3.6-7 8.5 8.5 0 0 1 3.6 7c0 1.6-.4 3.1-1.2 4.4l1.2 4.1-4.1-1.2" }]],
  bookmark: [["path", { d: "M6.5 3.5h11v17l-5.5-4-5.5 4z", fill: "currentColor" }]],
  share: [["path", { d: "M13.5 4.5 21 12l-7.5 7.5v-4.3c-5.4 0-8.6 1.6-10.5 5.3.6-5.6 3.6-9.8 10.5-10.6z", fill: "currentColor" }]],
  send: [["path", { d: "M21 3.5 10.2 13.8M21 3.5l-6.6 17-4.2-6.7-6.7-4.2z", "stroke-linejoin": "round" }]],
  dots: [["circle", { cx: "5", cy: "12", r: "1.6", fill: "currentColor" }], ["circle", { cx: "12", cy: "12", r: "1.6", fill: "currentColor" }],
    ["circle", { cx: "19", cy: "12", r: "1.6", fill: "currentColor" }]],
  thumb: [["path", { d: "M7.5 10.5v10h-4v-10zM7.5 10.5l3.8-7c1.6 0 2.7 1.3 2.4 2.9l-.7 4.1h5.8c1.2 0 2.1 1.1 1.8 2.3l-1.5 6.4c-.2 1-1 1.8-2.1 1.8H7.5" }]],
  remix: [["path", { d: "M4.5 12a7.5 7.5 0 0 1 13-5.1l2 2M19.5 4.5v4.4h-4.4M19.5 12a7.5 7.5 0 0 1-13 5.1l-2-2M4.5 19.5v-4.4h4.4" }]],
  search: [["circle", { cx: "10.5", cy: "10.5", r: "6.5" }], ["path", { d: "m15.5 15.5 5 5" }]],
  camera: [["rect", { x: "3", y: "6.5", width: "18", height: "13", rx: "3" }], ["circle", { cx: "12", cy: "13", r: "3.6" }], ["path", { d: "M8.5 6.5 10 4h4l1.5 2.5" }]],
  note: [["path", { d: "M9 17.5V5.5l10-2v12" }], ["circle", { cx: "6.5", cy: "17.5", r: "2.5", fill: "currentColor" }],
    ["circle", { cx: "16.5", cy: "15.5", r: "2.5", fill: "currentColor" }]],
  home: [["path", { d: "M3.5 11 12 3.5l8.5 7.5v9.5h-5.5v-6h-6v6H3.5z", "stroke-linejoin": "round" }]],
  plus: [["path", { d: "M12 6v12M6 12h12" }]],
  inbox: [["path", { d: "M4 5.5h16v13H4zM4 13h4.5l1.5 2.5h4l1.5-2.5H20", "stroke-linejoin": "round" }]],
  user: [["circle", { cx: "12", cy: "8.5", r: "4" }], ["path", { d: "M4.5 20.5c1-4 4-6 7.5-6s6.5 2 7.5 6" }]],
  reels: [["rect", { x: "3.5", y: "3.5", width: "17", height: "17", rx: "4.5" }], ["path", { d: "M3.5 8.5h17M9 3.5l2.5 5M14.5 3.5 17 8.5M10.5 11.5v6l5-3z" }]],
  subs: [["rect", { x: "3.5", y: "6.5", width: "17", height: "13", rx: "2" }], ["path", { d: "M6.5 3.5h11M10.5 10.5v6l5-3z" }]],
  shorts: [["path", {
    d: "M14.6 3.4c1.9-1 4.2-.3 5.2 1.6 1 1.9.3 4.2-1.6 5.2l-1.3.7 1.1.4c1.8.7 2.8 2.7 2.1 4.6-.3.8-.9 1.5-1.7 1.9l-8.9 4.8c-1.9 1-4.2.3-5.2-1.6"
      + "-1-1.9-.3-4.2 1.6-5.2l1.3-.7-1.1-.4C4.3 14 3.3 12 4 10.1c.3-.8.9-1.5 1.7-1.9z",
    fill: "currentColor",
  }],
    ["path", { d: "m10 9.5 5 2.5-5 2.5z", fill: "black", stroke: "none" }]],
  play: [["path", { d: "M8 5.5v13l10.5-6.5z", fill: "currentColor" }]],
  chevronLeft: [["path", { d: "m15 18-6-6 6-6", "stroke-linejoin": "round" }]],
  mute: [["path", { d: "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM16 9.5l5 5M21 9.5l-5 5", "stroke-linejoin": "round" }]],
  sound: [["path", { d: "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11", "stroke-linejoin": "round" }]],
};

export function videoIcon(documentRef, name, className = "promo-phone__icon") {
  const root = documentRef.createElementNS(SVG_NS, "svg");
  root.setAttribute("viewBox", "0 0 24 24");
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("focusable", "false");
  root.setAttribute("class", className);
  root.setAttribute("fill", "none");
  root.setAttribute("stroke", "currentColor");
  root.setAttribute("stroke-width", "1.8");
  root.setAttribute("stroke-linecap", "round");
  for (const [tag, attrs] of ICONS[name] || []) {
    const shape = documentRef.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, value);
    root.append(shape);
  }
  return root;
}

const ACCOUNT = { name: "Alexey Grigorev", tiktok: "al_grigor", instagram: "al_grigor", youtube: "@AlexeyGrigorev" };

function avatar(documentRef, className) {
  const img = el(documentRef, "img", `promo-phone__avatar ${className || ""}`.trim());
  img.setAttribute("src", AVATAR_ALEXEY);
  img.setAttribute("alt", "");
  return img;
}

function railItem(documentRef, icon, label, className = "") {
  const item = el(documentRef, "span", `promo-phone__rail-item ${className}`.trim());
  item.append(videoIcon(documentRef, icon));
  if (label) item.append(el(documentRef, "span", "promo-phone__rail-label", label));
  return item;
}

/** The caption under the video, cut to two lines with the platform's "more". */
function caption(documentRef, text, more) {
  const node = el(documentRef, "p", "promo-phone__caption");
  node.dataset.caption = "";
  node.append(el(documentRef, "span", "promo-phone__caption-text", text || ""));
  if (more) {
    const button = el(documentRef, "button", "promo-phone__more", more);
    button.type = "button";
    button.addEventListener("click", (event) => {
      event.stopPropagation?.();
      node.classList.toggle("is-open");
    });
    node.append(button);
  }
  return node;
}

function nav(documentRef, items) {
  const bar = el(documentRef, "div", "promo-phone__nav");
  for (const [icon, label, current] of items) {
    const item = el(documentRef, "span", `promo-phone__nav-item${current ? " is-current" : ""}`);
    item.append(videoIcon(documentRef, icon));
    if (label) item.append(el(documentRef, "span", "", label));
    bar.append(item);
  }
  return bar;
}

function tiktokChrome(documentRef, sections) {
  const top = el(documentRef, "div", "promo-phone__top promo-phone__top--center");
  top.append(el(documentRef, "span", "promo-phone__tab", "Following"), el(documentRef, "span", "promo-phone__tab is-current", "For You"));
  const search = videoIcon(documentRef, "search", "promo-phone__icon promo-phone__top-end");
  top.append(search);
  const rail = el(documentRef, "div", "promo-phone__rail");
  const who = el(documentRef, "span", "promo-phone__rail-item promo-phone__follow");
  who.append(avatar(documentRef), el(documentRef, "span", "promo-phone__badge", "+"));
  rail.append(who, railItem(documentRef, "heart", "12.4K"), railItem(documentRef, "bubble", "318"), railItem(documentRef, "bookmark", "1,204"),
    railItem(documentRef, "share", "96"));
  const disc = el(documentRef, "span", "promo-phone__disc");
  disc.append(avatar(documentRef));
  rail.append(disc);
  const info = el(documentRef, "div", "promo-phone__info");
  info.append(el(documentRef, "b", "promo-phone__handle", ACCOUNT.name), caption(documentRef, sections.tiktok, "more"));
  const sound = el(documentRef, "p", "promo-phone__sound");
  sound.append(videoIcon(documentRef, "note", "promo-phone__icon promo-phone__icon--sm"), `original sound - ${ACCOUNT.name}`);
  info.append(sound);
  const bottom = nav(documentRef, [["home", "Home", true], ["user", "Friends"], ["plus", ""], ["inbox", "Inbox"], ["user", "Profile"]]);
  bottom.children[2].classList.add("promo-phone__create");
  return { top, rail, info, bottom };
}

function instagramChrome(documentRef, sections) {
  const top = el(documentRef, "div", "promo-phone__top");
  top.append(el(documentRef, "b", "promo-phone__title", "Reels"), videoIcon(documentRef, "camera", "promo-phone__icon promo-phone__top-end"));
  const rail = el(documentRef, "div", "promo-phone__rail");
  rail.append(railItem(documentRef, "heartLine", "2,931"), railItem(documentRef, "bubbleLine", "84"), railItem(documentRef, "send", "212"),
    railItem(documentRef, "dots", ""));
  const audio = el(documentRef, "span", "promo-phone__audio");
  audio.append(avatar(documentRef));
  rail.append(audio);
  const info = el(documentRef, "div", "promo-phone__info");
  const who = el(documentRef, "div", "promo-phone__who");
  who.append(avatar(documentRef, "promo-phone__avatar--sm"), el(documentRef, "b", "", ACCOUNT.instagram), el(documentRef, "span", "promo-phone__pill", "Follow"));
  const sound = el(documentRef, "p", "promo-phone__sound");
  sound.append(videoIcon(documentRef, "note", "promo-phone__icon promo-phone__icon--sm"), `${ACCOUNT.instagram} · Original audio`);
  info.append(who, caption(documentRef, sections.instagram, "more"), sound);
  const bottom = nav(documentRef, [["home", ""], ["search", ""], ["plus", ""], ["reels", "", true], ["user", ""]]);
  return { top, rail, info, bottom };
}

function youtubeChrome(documentRef, sections) {
  const top = el(documentRef, "div", "promo-phone__top promo-phone__top--end");
  top.append(videoIcon(documentRef, "search"), videoIcon(documentRef, "dots"));
  const rail = el(documentRef, "div", "promo-phone__rail");
  const down = railItem(documentRef, "thumb", "Dislike", "promo-phone__dislike");
  rail.append(railItem(documentRef, "thumb", "3.1K"), down, railItem(documentRef, "bubbleLine", "142"), railItem(documentRef, "share", "Share"),
    railItem(documentRef, "remix", "Remix"));
  const channel = el(documentRef, "span", "promo-phone__audio promo-phone__audio--square");
  channel.append(avatar(documentRef));
  rail.append(channel);
  const info = el(documentRef, "div", "promo-phone__info");
  const who = el(documentRef, "div", "promo-phone__who");
  who.append(avatar(documentRef, "promo-phone__avatar--sm"), el(documentRef, "b", "", ACCOUNT.youtube),
    el(documentRef, "span", "promo-phone__pill promo-phone__pill--solid", "Subscribe"));
  const title = caption(documentRef, sections.youtube.title || sections.youtube.description, "");
  title.classList.add("promo-phone__caption--title");
  info.append(title, who);
  const bottom = nav(documentRef, [["home", "Home"], ["shorts", "Shorts", true], ["plus", ""], ["subs", "Subscriptions"], ["user", "You"]]);
  bottom.children[2].classList.add("promo-phone__create");
  return { top, rail, info, bottom };
}

const CHROME = { tiktok: tiktokChrome, instagram: instagramChrome, youtube: youtubeChrome };

/**
 * The phone. With `src` it plays the real video, muted, starting on hover
 * and toggled by a click; `poster` shows until then. Without `src` the
 * screen stays dark under the chrome (the desk shows the drop zone instead
 * when there is no video at all).
 */
export function createPhone(documentRef, unit, { platform = "tiktok", src = "", poster = "", sections = captionSections(unit?.body) } = {}) {
  const kind = CHROME[platform] ? platform : "tiktok";
  const label = SHORT_PLATFORMS.find(([name]) => name === kind)[1];
  const phone = el(documentRef, "div", `promo-phone promo-phone--${kind}`);
  phone.dataset.platform = kind;
  phone.setAttribute("aria-label", `${label} preview`);
  const screen = el(documentRef, "div", "promo-phone__screen");
  const video = el(documentRef, "video", "promo-phone__video");
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.setAttribute("muted", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("loop", "");
  video.setAttribute("preload", "metadata");
  if (poster) video.setAttribute("poster", poster);
  if (src) video.setAttribute("src", src);
  const play = () => video.play?.()?.catch?.(() => {});
  const playing = () => video.paused === false;
  const glyph = el(documentRef, "span", "promo-phone__play");
  glyph.append(videoIcon(documentRef, "play"));
  screen.addEventListener("mouseenter", () => {
    if (src) play();
  });
  screen.addEventListener("mouseleave", () => {
    if (src) video.pause?.();
  });
  screen.addEventListener("click", () => {
    if (!src) return;
    if (playing()) video.pause?.();
    else play();
  });
  const sound = el(documentRef, "button", "promo-phone__sound-toggle");
  sound.type = "button";
  sound.setAttribute("aria-label", "Sound on");
  sound.title = "Sound on";
  sound.append(videoIcon(documentRef, "mute"));
  sound.addEventListener("click", (event) => {
    event.stopPropagation?.();
    video.muted = !video.muted;
    sound.replaceChildren(videoIcon(documentRef, video.muted ? "mute" : "sound"));
    sound.setAttribute("aria-label", video.muted ? "Sound on" : "Sound off");
    sound.title = video.muted ? "Sound on" : "Sound off";
    if (!video.muted) play();
  });
  const chrome = CHROME[kind](documentRef, sections);
  const scrim = el(documentRef, "span", "promo-phone__scrim");
  screen.append(video, scrim, glyph, chrome.top, chrome.rail, chrome.info);
  if (src) screen.append(sound);
  phone.append(screen, chrome.bottom);
  return phone;
}

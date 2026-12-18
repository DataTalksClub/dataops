import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument } from "./support/fake-dom.mjs";
import {
  captionSections, clock, composeCaptions, createPhone, shortExcerpt, videoChecks,
} from "../src/surfaces/promotion-video-card.js";
import { createVideoDetail, resetVideoStateForTests, uploadVideo, videoType } from "../src/surfaces/promotion-video.js";
import { excerpt } from "../src/surfaces/promotion-queue.js";
import { platformsFor } from "../src/surfaces/promotion-preview.js";

const BODY = [
  "TikTok",
  "How I review a week of posts in 30 seconds #buildinpublic",
  "",
  "Instagram",
  "Reviewing a week of posts in 30 seconds.",
  "",
  "YouTube",
  "Title: Reviewing a week of posts in 30 seconds",
  "The whole review flow, start to finish.",
].join("\n");

const MEDIA = { key: "promotion-media/v-1/k/clip.mp4", name: "clip.mp4", contentType: "video/mp4", size: 38 * 1024 ** 2, durationSec: 42, width: 1080, height: 1920 };

const unit = (extra = {}) => ({
  id: "v-1",
  occasionKey: "card:1",
  channel: "alexey-shorts",
  title: "Review flow short",
  body: BODY,
  plannedDate: "2026-12-08",
  status: "draft",
  version: 3,
  versions: [],
  ...extra,
});

const ui = (extra = {}) => ({ platform: {}, version: {}, diff: {}, collapsed: true, editing: null, draft: null, requesting: null, requestText: "", ...extra });

function fakeApi(routes = {}) {
  const calls = [];
  const api = async (path, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path, body });
    const handler = routes[`${method} ${path}`];
    if (!handler) return {};
    return typeof handler === "function" ? handler(body) : handler;
  };
  return { api, calls };
}

function detail(u, { owner = true, state = ui(), routes } = {}) {
  resetVideoStateForTests();
  const calls = [];
  const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const doc = new FakeDocument();
  const { api, calls: apiCalls } = fakeApi(routes);
  const out = createVideoDetail(doc, { unit: u, viewer: { owner }, ui: state, actions, api });
  return { ...out, calls, apiCalls, doc, state };
}

test("captions: one section per platform, YouTube's Title line, and a body without headings counts for all", () => {
  const sections = captionSections(BODY);
  assert.equal(sections.tiktok, "How I review a week of posts in 30 seconds #buildinpublic");
  assert.equal(sections.instagram, "Reviewing a week of posts in 30 seconds.");
  assert.deepEqual(sections.youtube, { title: "Reviewing a week of posts in 30 seconds", description: "The whole review flow, start to finish." });
  assert.deepEqual(captionSections(composeCaptions(sections)), sections, "Save writes what it reads");

  const plain = captionSections("One caption for all");
  assert.equal(plain.tiktok, "One caption for all");
  assert.equal(plain.instagram, "One caption for all");
  assert.equal(plain.youtube.title, "");

  assert.equal(captionSections("TikTok\nOnly TikTok").instagram, "Only TikTok", "a missing platform shows the first caption");
  assert.equal(shortExcerpt(unit()), "How I review a week of posts in 30 seconds #buildinpublic");
  assert.equal(excerpt(unit()), shortExcerpt(unit()), "the queue row shows the caption, not the headings");
  assert.deepEqual(platformsFor(unit()).map(([kind]) => kind), ["tiktok", "instagram", "youtube"]);
  assert.equal(clock(42), "0:42");
  assert.equal(clock(3725), "1:02:05");
});

test("checks: Shorts over a minute warn, over three minutes stop; Reels past 90s; TikTok 10 min; 9:16; caption limits", () => {
  const at = (durationSec, more = {}) => unit({ media: { ...MEDIA, durationSec, ...more } });
  assert.deepEqual(videoChecks(at(42), "youtube"), []);
  assert.equal(videoChecks(at(75), "youtube")[0].tone, "warn");
  assert.match(videoChecks(at(75), "youtube")[0].text, /over 1:00/);
  assert.equal(videoChecks(at(200), "youtube")[0].tone, "over");
  assert.match(videoChecks(at(95), "instagram")[0].text, /Reels over 1:30/);
  assert.deepEqual(videoChecks(at(95), "tiktok"), []);
  assert.equal(videoChecks(at(700), "tiktok")[0].tone, "over");
  const wide = videoChecks(at(30, { width: 1920, height: 1080 }), "tiktok");
  assert.match(wide[0].text, /1920×1080 is not 9:16/);

  const long = unit({ media: MEDIA, body: `TikTok\n${"a".repeat(2201)}\n\nYouTube\nTitle: ${"t".repeat(101)}\nDesc [LINK]` });
  assert.match(videoChecks(long, "tiktok")[0].text, /Caption 2,201 \/ 2,200/);
  const yt = videoChecks(long, "youtube").map((check) => check.text);
  assert.ok(yt.some((text) => /Title 101 \/ 100/.test(text)));
  assert.ok(yt.some((text) => /Fill before it goes out: \[LINK\]/.test(text)));
  assert.match(videoChecks(unit({ body: "TikTok\nhi" }), "youtube")[0].text, /No YouTube title/);
});

test("no video yet: a calm drop zone, Approve waits for the video", () => {
  const { body, foot } = detail(unit());
  const zone = body.querySelector(".promo-vdrop");
  assert.ok(zone);
  assert.equal(zone.querySelector(".promo-vdrop__title").textContent, "Drop a video or choose a file");
  assert.ok(zone.querySelector('input[type="file"]') || zone.querySelector('[data-act="choose-video"]'));
  assert.equal(body.querySelector(".promo-phone"), null);
  // The record: Approve in the Next band waits for the video; nothing is pinned in a foot.
  assert.equal(foot, null);
  assert.match(body.querySelector(".dk-next__text").textContent, /Attach the video, then approve it/);
  const approve = body.querySelector('.dk-next [data-act="approve"]');
  assert.equal(approve.disabled, true);
  assert.equal(approve.title, "Attach the video first");
  assert.deepEqual(body.querySelectorAll(".dk-record__actions .dk-button--secondary").map((b) => b.textContent).filter(Boolean), ["Request changes", "Edit captions"]);
  assert.ok(body.querySelector('.dk-record__more [data-act="reject"]'));
  assert.match(body.querySelector(".dk-record__context").textContent, /^Short video · TikTok, Instagram Reels, YouTube Shorts · /);
  assert.deepEqual(body.querySelectorAll(".dk-record__section-head .promo-desk__tab").map((tab) => tab.getAttribute("aria-label")), ["TikTok", "Instagram Reels", "YouTube Shorts"]);
});

test("with a video: the phone shows the platform's chrome and its own caption, and plays the signed URL", async () => {
  const routes = { "GET /units/v-1/media": { url: "https://s3.test/play", posterUrl: "https://s3.test/poster", downloadUrl: "https://s3.test/dl", expiresIn: 3600 } };
  const state = ui();
  const first = detail(unit({ media: MEDIA }), { state, routes });
  const phone = first.body.querySelector(".promo-phone");
  assert.equal(phone.dataset.platform, "tiktok");
  assert.equal(phone.querySelector(".promo-phone__caption-text").textContent, "How I review a week of posts in 30 seconds #buildinpublic");
  assert.ok(phone.querySelector(".promo-phone__rail"), "TikTok's right rail");
  assert.match(phone.querySelector(".promo-phone__sound").textContent, /original sound/);
  assert.equal(first.body.querySelector('[data-act="approve"]').disabled, false);
  assert.deepEqual(first.apiCalls[0], { method: "GET", path: "/units/v-1/media", body: undefined });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(first.calls.at(-1), ["repaint"], "repaints once the playback link arrives");

  // The repaint finds the link cached and plays it.
  const doc = new FakeDocument();
  const { api } = fakeApi(routes);
  const again = createVideoDetail(doc, { unit: unit({ media: MEDIA }), viewer: { owner: true }, ui: state, actions: { repaint() {} }, api });
  const video = again.body.querySelector(".promo-phone__video");
  assert.equal(video.getAttribute("src"), "https://s3.test/play");
  assert.equal(video.getAttribute("poster"), "https://s3.test/poster");
  assert.equal(again.body.querySelector('[data-act="download-video"]').href, "https://s3.test/dl");

  state.platform["v-1"] = "youtube";
  const yt = createVideoDetail(doc, { unit: unit({ media: MEDIA }), viewer: { owner: true }, ui: state, actions: { repaint() {} }, api });
  const ytPhone = yt.body.querySelector(".promo-phone");
  assert.equal(ytPhone.dataset.platform, "youtube");
  assert.equal(ytPhone.querySelector(".promo-phone__caption-text").textContent, "Reviewing a week of posts in 30 seconds");
  assert.ok(ytPhone.querySelector(".promo-phone__pill--solid"), "Shorts' Subscribe button");

  const ig = createPhone(doc, unit(), { platform: "instagram" });
  assert.equal(ig.querySelector(".promo-phone__caption-text").textContent, "Reviewing a week of posts in 30 seconds.");
  assert.equal(ig.querySelector(".promo-phone__title").textContent, "Reels");
});

test("upload: poster then video to presigned URLs with progress, then attach; a failure shows in the drop zone", async () => {
  resetVideoStateForTests();
  const { api, calls } = fakeApi({
    "POST /units/v-1/media/upload-url": (body) => ({ url: `https://s3.test/put/${body.name}`, key: `promotion-media/v-1/x/${body.name}`, headers: { "content-type": body.contentType } }),
    "PUT /units/v-1/media": (body) => ({ unit: unit({ media: { ...body }, version: 4 }) }),
  });
  const puts = [];
  const steps = [];
  const poster = { size: 2048 };
  const file = { name: "clip.mov", type: "video/quicktime", size: 5000 };
  const deps = {
    capture: async () => ({ durationSec: 42.5, width: 1080, height: 1920, poster }),
    put: async (url, payload, headers, onProgress) => {
      puts.push({ url, payload, headers });
      onProgress?.(2500, 5000);
    },
  };
  const saved = await uploadVideo(unit(), file, { api, deps, onChange: (state) => steps.push(state && { ...state }) });
  assert.equal(saved.media.key, "promotion-media/v-1/x/clip.mov");
  assert.deepEqual(calls.map((call) => `${call.method} ${call.path}`), [
    "POST /units/v-1/media/upload-url", "POST /units/v-1/media/upload-url", "PUT /units/v-1/media",
  ]);
  assert.deepEqual(calls[0].body, { kind: "poster", name: "poster.jpg", contentType: "image/jpeg", size: 2048 });
  assert.deepEqual(calls[1].body, { kind: "video", name: "clip.mov", contentType: "video/quicktime", size: 5000 });
  assert.equal(puts[0].payload, poster);
  assert.equal(puts[1].payload, file);
  assert.deepEqual(puts[1].headers, { "content-type": "video/quicktime" });
  assert.deepEqual(calls[2].body, {
    key: "promotion-media/v-1/x/clip.mov", name: "clip.mov", contentType: "video/quicktime", size: 5000,
    durationSec: 42.5, width: 1080, height: 1920, posterKey: "promotion-media/v-1/x/poster.jpg", version: 3,
  });
  assert.ok(steps.some((state) => state?.phase === "uploading" && state.loaded === 2500), "progress is reported");
  assert.equal(steps.at(-1), null, "done: the desk reloads");

  // A refused PUT (no CORS on the bucket, say) leaves the error on the drop zone.
  const failing = { ...deps, put: async () => { throw new Error("the storage bucket refused the upload (network or CORS)"); } };
  assert.equal(await uploadVideo(unit(), file, { api, deps: failing }), null);
  const doc = new FakeDocument();
  const view = createVideoDetail(doc, { unit: unit(), viewer: { owner: true }, ui: ui(), actions: { repaint() {} }, api });
  assert.match(view.body.querySelector(".promo-vdrop__error").textContent, /refused the upload/);
  assert.equal(view.body.querySelector(".promo-vdrop__title").textContent, "Drop a video or choose a file");

  // Mid-upload, a repaint keeps the progress bar.
  resetVideoStateForTests();
  let release;
  const slow = {
    ...deps,
    put: (url, payload, headers, onProgress) => (payload === file
      ? new Promise((resolve) => { onProgress?.(1000, 5000); release = resolve; })
      : Promise.resolve()),
  };
  const pending = uploadVideo(unit(), file, { api, deps: slow });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const mid = createVideoDetail(doc, { unit: unit(), viewer: { owner: true }, ui: ui(), actions: { repaint() {} }, api });
  const bar = mid.body.querySelector(".promo-vdrop__bar");
  assert.ok(bar, "the bar survives a repaint");
  assert.equal(bar.getAttribute("aria-valuenow"), "20");
  release();
  await pending;

  assert.equal(await uploadVideo(unit(), { name: "talk.avi", type: "video/x-msvideo", size: 10 }, { api, deps }), null);
  assert.equal(videoType({ name: "A.MOV", type: "" }), "video/quicktime");
});

test("publishing by hand: an approved short offers download, copy and Mark published per platform", async () => {
  const routes = { "POST /units/v-1/published": (body) => ({ unit: unit({ publishedUrls: { [body.platform]: body.url } }) }) };
  const approved = unit({ media: MEDIA, status: "approved" });
  const { body, calls, apiCalls } = detail(approved, { routes });
  const form = body.querySelector(".promo-video__mark");
  const input = form.querySelector('[data-act="published-url"]');
  input.value = "not a link";
  await form.dispatch("submit");
  assert.match(body.querySelector(".promo-video__error").textContent, /full link/);
  input.value = "https://www.tiktok.com/@al_grigor/video/1";
  await form.dispatch("submit");
  const posted = apiCalls.find((call) => call.path === "/units/v-1/published");
  assert.deepEqual(posted.body, { platform: "tiktok", url: "https://www.tiktok.com/@al_grigor/video/1", version: 3 });
  assert.deepEqual(calls.at(-1), ["reload"]);
  assert.ok(body.querySelector('[data-act="copy-caption"]'));

  const done = detail(unit({ media: MEDIA, status: "approved", publishedUrls: { tiktok: "https://www.tiktok.com/@al_grigor/video/1" } }));
  assert.match(done.body.querySelector(".promo-video__published").textContent, /Published/);
  assert.match(done.body.querySelector(".dk-next").textContent, /Post the rest by hand.*Out on 1 of 3/);

  const draft = detail(unit({ media: MEDIA }));
  assert.equal(draft.body.querySelector(".promo-video__mark"), null, "nothing to publish before approval");
});

test("editing the captions: three fields, Save writes the sections back, Request changes sends the note", async () => {
  const state = ui({ editing: "v-1" });
  const { body, foot, calls } = detail(unit({ media: MEDIA }), { state });
  const fields = body.querySelectorAll("[data-field]").map((field) => field.dataset.field);
  assert.deepEqual(fields, ["tiktok", "instagram", "youtube-title", "youtube-description"]);
  const title = body.querySelector('[data-field="youtube-title"]');
  title.value = "A sharper title";
  await title.dispatch("input");
  await foot.querySelector('[data-act="save-approve"]').click();
  const [name, , saved, options] = calls.at(-1);
  assert.equal(name, "save");
  assert.equal(captionSections(saved).youtube.title, "A sharper title");
  assert.equal(captionSections(saved).tiktok, "How I review a week of posts in 30 seconds #buildinpublic");
  assert.deepEqual(options, { approve: true });

  const asking = detail(unit({ media: MEDIA }), { state: ui({ requesting: "v-1" }) });
  const text = asking.foot.querySelector(".promo-desk__ask");
  text.value = "Shorter caption";
  await asking.foot.querySelector('[data-act="send-request"]').click();
  const request = asking.calls.find(([name]) => name === "requestChanges");
  assert.equal(request[2], "Shorter caption");
});

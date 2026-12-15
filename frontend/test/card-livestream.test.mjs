import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  livestreamMessage, livestreamNeedsRetry, livestreamProblem, livestreamStatus, renderCardLivestream, renderTaskLivestream,
} from "../src/surfaces/work-detail/card-livestream.js";
import { FakeDocument, FakeElement } from "./support/fake-dom.mjs";

const savedDocument = globalThis.document;
afterEach(() => { globalThis.document = savedDocument; });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const card = { id: "c1", version: 4, status: "active" };
const WATCH = "https://www.youtube.com/watch?v=abcDEF12345";

const view = (overrides = {}) => ({
  cardVersion: 4,
  config: { mode: "off", privacy: "public", zoomMeetingId: "123456789", zoomMeetingSource: "event", eventZoomMeetingId: "123456789" },
  listing: true,
  closed: false,
  sync: null,
  website: null,
  ...overrides,
});
const website = (fields) => ({
  available: true, mode: "auto", state: "waiting", stateLabel: null, privacy: "public", zoomMeetingId: "123456789", providerReady: true,
  watchUrl: null, studioUrl: null, studioPageUrl: null, prepareAt: null, preparedAt: null, startedAt: null, liveAt: null, sentAt: null,
  lastError: null, attempts: 0, updatedAt: null, ...fields,
});

async function mount(initial, respond = async () => ({ livestream: initial })) {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  let reloads = 0;
  const section = renderCardLivestream({
    request: async (url, options = {}) => {
      calls.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      return options.method ? respond(JSON.parse(options.body)) : { livestream: initial };
    },
    workApiUrl: (path) => path,
    reload: async () => { reloads++; },
    schedule: (run, ms) => { if (!ms) setTimeout(run, 0); },
  }, card);
  await tick(); await tick();
  return { section, calls, reloads: () => reloads };
}
const controls = (section) => {
  const selects = section.querySelectorAll("select");
  return {
    mode: selects[0], privacy: selects[1], zoom: section.querySelector("input"),
    save: section.querySelector("button[type=submit]") || section.querySelectorAll("button")[0],
    retry: section.querySelector("[data-livestream-retry]") || section.querySelectorAll("button")[1],
  };
};

test("Off shows only the mode, with nothing to save", async () => {
  const { section, calls } = await mount(view());
  const { mode, privacy, zoom, save, retry } = controls(section);
  assert.deepEqual(calls.map((call) => call.url), ["/api/cards/c1/livestream"]);
  assert.equal(mode.value, "off");
  assert.equal(privacy.parentElement.hidden, true);
  assert.equal(zoom.parentElement.hidden, true);
  assert.equal(save.hidden, true, "nothing changed, so there is no Save");
  assert.equal(retry.hidden, true);
  assert.equal(save.parentElement.hidden, true, "no empty footer");
  assert.equal(section.querySelector(".card-event-lifecycle-status").hidden, true, "Off is said once, by the select");
});

test("choosing Automatic saves the opt-in at the Card version; an empty Zoom field follows the event meeting", async () => {
  const saved = view({ cardVersion: 5, config: { ...view().config, mode: "auto" }, sync: { status: "pending" } });
  const { section, calls, reloads } = await mount(view(), async () => ({ livestream: saved }));
  const { mode, zoom, save } = controls(section);
  mode.value = "auto";
  await mode.dispatch("change");
  assert.equal(zoom.parentElement.hidden, false);
  assert.equal(zoom.placeholder, "Event's Zoom meeting");
  assert.equal(save.hidden, false);
  await section.dispatch("submit");
  const post = calls.find((call) => call.method === "POST");
  assert.deepEqual(post.body, { action: "set", expectedVersion: 4, mode: "auto", privacy: "public", zoomMeetingId: null });
  assert.equal(reloads(), 1);
  assert.equal(save.hidden, true);
});

test("an invalid Zoom meeting id is refused before anything is sent", async () => {
  const { section, calls } = await mount(view({ config: { ...view().config, mode: "manual" } }));
  const { zoom } = controls(section);
  zoom.value = "12-34";
  await zoom.dispatch("input");
  await section.dispatch("submit");
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);
  assert.match(section.querySelector("[data-livestream-message]").textContent, /9 to 12 digits/);
});

test("waiting reads back the prepare time; live reads back the watch and Studio links", async () => {
  const waiting = view({ config: { ...view().config, mode: "auto" }, website: website({ prepareAt: "2030-06-01T15:00:00Z" }) });
  assert.deepEqual(livestreamStatus(waiting), { text: "Scheduled", style: "proposed", state: "waiting" });
  const first = await mount(waiting);
  assert.ok(first.section.textContent.includes("Prepare time"));
  assert.equal(first.section.querySelector("time").getAttribute("datetime"), "2030-06-01T15:00:00Z");

  const live = view({ config: { ...view().config, mode: "auto" }, website: website({
    state: "live", stateLabel: "Live on YouTube", watchUrl: WATCH, studioPageUrl: "https://datatalks.club/studio/events/481", liveAt: "2030-06-01T16:01:00Z",
  }) });
  const second = await mount(live);
  const links = second.section.querySelectorAll("a");
  assert.deepEqual(links.map((anchor) => anchor.href), [WATCH, "https://datatalks.club/studio/events/481"]);
  assert.ok(second.section.textContent.includes("Live on YouTube"));
  assert.ok(second.section.textContent.includes("Live since"));
});

test("a website failure shows its safe message and Retry, which proxies the website retry", async () => {
  const failed = view({ config: { ...view().config, mode: "auto" }, website: website({ state: "failed", lastError: { code: "zoom_not_started", message: "The host did not start Zoom.", at: null } }) });
  assert.equal(livestreamNeedsRetry(failed), true);
  assert.deepEqual(livestreamProblem(failed), { text: "The host did not start Zoom.", at: null });
  assert.equal(livestreamMessage(failed), "", "the failure is said once, in the callout");
  const recovered = view({ config: failed.config, website: website({ state: "prepared" }) });
  const { section, calls } = await mount(failed, async () => ({ livestream: recovered }));
  const { retry } = controls(section);
  assert.equal(retry.hidden, false);
  assert.equal(section.querySelector("[data-livestream-problem]").hidden, false);
  assert.match(retry.className, /dk-button--primary/, "Retry is the one action while nothing else changed");
  await retry.click();
  assert.deepEqual(calls.find((call) => call.method === "POST").body, { action: "retry" });
  assert.equal(retry.hidden, true);
  assert.equal(section.querySelector("[data-livestream-problem]").hidden, true);
});

test("before the website answers, the send status is named honestly", () => {
  const on = { ...view().config, mode: "auto" };
  assert.equal(livestreamStatus(view({ config: on, sync: { status: "not-ready" } })).text, "Website not ready");
  assert.equal(livestreamStatus(view({ config: on, sync: { status: "waiting-listing" }, listing: false })).text, "Waiting for the listing");
  assert.equal(livestreamMessage(view({ config: on, listing: false })), "Sent once the Card is published to datatalks.club.");
  assert.equal(livestreamMessage(view({ config: on, listing: false, link: { state: "verified" } })), "Sent through the Event page linked on the Card.");
  assert.equal(livestreamStatus(view({ config: on, website: { available: false, code: "site-not-ready" }, sync: { status: "failed" } })).text, "Not sent");
});

test("the Task view reads the same state back without any controls", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const section = renderTaskLivestream({
    request: async (url) => { calls.push(url); return { livestream: view({ config: { ...view().config, mode: "auto" }, website: website({ state: "sent", watchUrl: WATCH }) }) }; },
    workApiUrl: (path) => path,
    schedule: (run) => setTimeout(run, 0),
  }, "c1");
  await tick(); await tick();
  assert.deepEqual(calls, ["/api/cards/c1/livestream"]);
  assert.equal(section.querySelectorAll("select").length, 0);
  assert.equal(section.querySelectorAll("button").length, 0);
  assert.ok(section.textContent.includes("Live, email sent"));
  assert.equal(section.querySelector("a").href, WATCH);
});

test("a new Card opens on Automatic with nothing to save; choosing Off is the opt-out, sent as Off alone", async () => {
  const waiting = { status: "waiting-listing", message: "Sent once the Card has its datatalks.club event." };
  const on = view({ config: { ...view().config, mode: "auto" }, listing: false, sync: waiting });
  const off = view({ cardVersion: 5, config: { ...view().config, mode: "off" }, listing: false, sync: waiting });
  const { section, calls, reloads } = await mount(on, async () => ({ livestream: off }));
  const { mode, privacy, save } = controls(section);
  assert.equal(mode.value, "auto");
  assert.equal(privacy.parentElement.hidden, false);
  assert.equal(save.hidden, true, "the default is already stored: there is nothing to do unless the stream is not wanted");
  assert.equal(section.querySelector(".card-event-lifecycle-status").textContent, "Waiting for the listing");
  mode.value = "off";
  await mode.dispatch("change");
  assert.equal(save.hidden, false);
  assert.equal(privacy.parentElement.hidden, true, "Off has nothing else to choose");
  await section.dispatch("submit");
  const post = calls.find((call) => call.method === "POST");
  assert.deepEqual(post.body, { action: "set", expectedVersion: 4, mode: "off" });
  assert.equal(reloads(), 1);
  assert.equal(section.querySelector(".card-event-lifecycle-status").hidden, true, "Off is said once, by the select");
});

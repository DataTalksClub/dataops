import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isPublicEventCard, renderCardPublicEvent, renderPublicEventSection } from "../src/surfaces/work-detail/card-public-event.js";
import { FakeDocument, FakeElement } from "./support/fake-dom.mjs";
const savedDocument = globalThis.document;
afterEach(() => { globalThis.document = savedDocument; });

const card = {
  id: "c1", version: 7, status: "active", title: "Agents", description: "INTERNAL notes",
  people: ["person-ada"], templateDefinitionSnapshot: { type: "workshop" },
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("only own supported event Cards get a Public event section", () => {
  assert.equal(isPublicEventCard(card), true);
  assert.equal(isPublicEventCard({ ...card, sponsored: true }), false);
  assert.equal(isPublicEventCard({ ...card, templateDefinitionSnapshot: { type: "newsletter" } }), false);
  assert.equal(isPublicEventCard({ ...card, status: "archived" }), false);
  assert.equal(isPublicEventCard({ ...card, templateDefinitionSnapshot: { type: "newsletter" }, publicSite: {} }), true);
});

test("the live FDE Card shape resolves the Webinar template on workspace and direct navigation", async () => {
  const root = new FakeElement("main");
  globalThis.document = new FakeDocument(root);
  const template = { id: "d4ca5ed0-ac61-4300-bc64-f57e9edd7b7d", type: "webinar" };
  const fde = { ...card, templateId: template.id, templateDefinitionSnapshot: { eventPolicy: {}, taskRefs: [] } };
  const calls = [];
  const scheduled = [];
  const options = {
    request: async (url) => {
      calls.push(url);
      return url.startsWith("/api/templates/")
        ? { template }
        : { publicEvent: { ready: true, mode: "adopt" } };
    },
    workApiUrl: (path) => path,
    reload: async () => {},
    schedule: (run) => scheduled.push(run),
  };
  assert.equal(isPublicEventCard(fde, [template]), true);
  assert.equal(isPublicEventCard(fde), false);
  const anchor = renderPublicEventSection(options, fde, []);
  anchor.replaceWith = (replacement) => root.replaceChildren(replacement);
  root.append(anchor);
  await tick();
  assert.deepEqual(calls, [`/api/templates/${template.id}`]);
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  await tick();
  assert.deepEqual(calls, [`/api/templates/${template.id}`, "/api/cards/c1/public-event"]);
  assert.ok(root.textContent.includes("Link existing event"));
});

test("the first Publish saves the public fields, then publishes at the saved version; the internal description is never sent", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  let reloaded = 0;
  const section = renderCardPublicEvent({
    request: async (url, options = {}) => {
      calls.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (options.method === "PUT") return { card: { version: 8 } };
      return { publicEvent: { status: "off", ready: true } };
    },
    workApiUrl: (path) => path,
    reload: async () => { reloaded += 1; },
  }, card);
  assert.ok(section.textContent.includes("Public event"));
  assert.ok(!section.textContent.includes("INTERNAL notes"));
  const [description] = section.querySelectorAll("textarea");
  description.value = "Public text\n\n  ";
  const [speaker] = section.querySelectorAll("input");
  speaker.value = "Ada";
  await section.dispatch("submit");
  const writes = calls.filter((call) => call.method !== "GET");
  // Saved byte for byte: trailing whitespace can be part of an adopted website description.
  assert.deepEqual(writes[0].body, { expectedVersion: 7, publicDescription: "Public text\n\n  ", publicSpeakers: [{ short: "ada", personId: "person-ada" }] });
  assert.deepEqual(writes[1], { url: "/api/cards/c1/public-event", method: "POST", body: { action: "publish", expectedVersion: 8 } });
  assert.ok(!JSON.stringify(writes).includes("INTERNAL"));
  assert.equal(reloaded, 1);
});

test("a blocked sync shows what to fix and a Retry that repeats the same sync", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const published = { ...card, publicSite: { requestedBy: "u", requestedAt: "2030-01-01T00:00:00.000Z", mode: "create" } };
  const section = renderCardPublicEvent({
    request: async (url, options = {}) => {
      calls.push({ url, method: options.method || "GET" });
      return { publicEvent: { status: "blocked", message: 'Speaker "ada" has no published portrait on datatalks.club.' } };
    },
    workApiUrl: (path) => path,
    reload: async () => {},
  }, published);
  await tick();
  assert.ok(section.textContent.includes("Needs attention"));
  assert.ok(section.textContent.includes("no published portrait"));
  const retry = section.querySelector("[data-public-event-retry]");
  assert.equal(retry.hidden, false);
  await retry.dispatch("click");
  assert.deepEqual(calls.filter((call) => call.method === "POST"), [{ url: "/api/cards/c1/public-event", method: "POST" }]);
  assert.ok(section.textContent.includes("Save public fields"));
});

test("the status loads after the panel mounts the section, even though it is rendered detached", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const section = renderCardPublicEvent({
    request: async (url, options = {}) => { calls.push({ url, method: options.method || "GET" }); return { publicEvent: { published: false, ready: true, mode: "adopt" } }; },
    workApiUrl: (path) => path,
    reload: async () => {},
  }, { ...card, cardLinks: [{ name: "Event page", url: "https://datatalks.club/events/477/fde" }] });
  // The panel builds the section first and appends it afterwards.
  section.isConnected = false;
  assert.equal(calls.length, 0);
  section.isConnected = true;
  await tick();
  await tick();
  assert.deepEqual(calls, [{ url: "/api/cards/c1/public-event", method: "GET" }]);
  assert.ok(section.textContent.includes("Ready to link"));
  const check = section.querySelector("[data-public-event-check-button]");
  assert.equal(check.hidden, false, "an adoption can be checked against the website before Publish");
});

test("the read-only website check lists each differing field before anything is bound", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const section = renderCardPublicEvent({
    request: async (url) => {
      calls.push(url);
      if (url.endsWith("?check=1")) {
        return { publicEvent: { published: false, ready: true, mode: "adopt", check: { ok: false, seedDescription: false, fields: [
          { field: "title", equal: true },
          { field: "start_datetime", equal: false, card: "2027-01-25T14:15:00.000Z", site: "2027-01-25T14:15:00+01:00" },
        ] } } };
      }
      return { publicEvent: { published: false, ready: true, mode: "adopt" } };
    },
    workApiUrl: (path) => path,
    reload: async () => {},
  }, card);
  await tick();
  await section.querySelector("[data-public-event-check-button]").dispatch("click");
  const list = section.querySelector("[data-public-event-check]");
  assert.equal(list.hidden, false);
  assert.ok(list.textContent.includes("start_datetime"));
  assert.ok(!list.textContent.includes("title:"));
  assert.ok(calls.every((url) => url.startsWith("/api/cards/c1/public-event")));
});

test("syncing shows cover upload progress and keeps polling only while mounted", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const scheduled = [];
  let gets = 0;
  const published = { ...card, publicSite: { requestedBy: "u", requestedAt: "2030-01-01T00:00:00.000Z", mode: "create" } };
  const section = renderCardPublicEvent({
    request: async () => { gets += 1; return { publicEvent: { published: true, status: "syncing", message: "Uploading the cover (40 of 81 parts)…", progress: { uploaded: 40, total: 81 } } }; },
    workApiUrl: (path) => path,
    reload: async () => {},
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); return 0; },
  }, published);
  assert.equal(scheduled.length, 1);
  await scheduled.shift().fn();
  assert.equal(gets, 1);
  assert.ok(section.textContent.includes("Syncing"));
  assert.ok(section.textContent.includes("Uploading the cover: 40 of 81 parts."));
  assert.equal(scheduled[0].ms, 3000);
  section.isConnected = false;
  await scheduled.shift().fn();
  assert.equal(gets, 1, "a removed section stops polling");
});

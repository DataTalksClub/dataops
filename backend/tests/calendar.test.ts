import { withOwnerAvailability, installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert";
import fs from "fs/promises";
import path from "path";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/handler";
import { createTables } from "../scripts/local-dynamodb";
import { getClient } from "../src/db/client";
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createUserWithId } from "../src/db/users";
import { humanBearer } from "./helpers/human-bearer";
import {
  builtInHolidayGeneration,
  holidaySnapshot,
} from "../src/calendar/holidays";
import {
  persistHolidayGeneration,
  readHolidayGeneration,
  setHolidaySyncFailureForTests,
} from "../src/db/calendarHolidays";
import { buildNewsletterIssue, issueItem, createNewsletterIssue } from "../src/db/newsletterIssues";
import { TABLE_CALENDAR, TABLE_NEWSLETTER_SLOTS } from "../src/db/tableNames";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { newsletterOverlayItem } from "../src/calendar/newsletterOverlay";
import { markCourseLaunchDuplicates } from "../src/calendar/entities";
import { calendarHoldOverlay, markDuplicateCalendarHolds, suppressPublicEventSlots } from "../src/calendar/holdOverlay";
import { createTemplate } from "../src/db/templates";
import { createPodcastEpisode, getPodcastEpisode } from "../src/db/podcastEpisodes";
import { buildEventLines, loadNewsletterEvents } from "../src/newsletter/eventsList";
import { deleteCardCascade } from "../src/db/cardDeletion";
import { saveCalendarOverlaySettings } from "../src/db/calendar";
import { setOwnerCalendarProviderClientsForTests as setOwnerCalendarClients } from "../src/calendar/ownerCalendarOverlay";
const invoke = (
  method: string,
  pathName: string,
  body?: unknown,
  headers: Record<string, string> = {},
  query: Record<string, string> = {},
) =>
  handler(
    {
      httpMethod: method,
      path: pathName,
      body: body === undefined ? null : JSON.stringify(body),
      headers,
      queryStringParameters: query,
    },
    {},
  );
const parse = (r: any) => JSON.parse(r.body);
describe("operations calendar", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    installOwnerAvailabilityFixture();
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
  });
  after(stopLocal);
  beforeEach(installOwnerAvailabilityFixture);
  afterEach(() => {
    process.env.SKIP_AUTH = "true";
  });
  it("does not offer owner slots on dates with public calendar events", () => {
    const items: any[] = [
      { provider: "owner-calendar", id: "owner-slot:2030-05-12:midday", startDate: "2030-05-12", slot: "midday", isAvailableSlot: true },
      { provider: "owner-calendar", id: "owner-slot:2030-05-13:midday", startDate: "2030-05-13", slot: "midday", isAvailableSlot: true },
      { provider: "owner-calendar", id: "owner-slot:2030-05-12:call:11:00", startDate: "2030-05-12", slot: "call", isAvailableSlot: true },
      { provider: "calendar-holds", id: "calendar-hold:h1", startDate: "2030-05-12", isAvailableSlot: false },
    ];
    const result = suppressPublicEventSlots(items, ["2030-05-12"]);
    assert.deepEqual(result.map((item) => item.id), [
      "owner-slot:2030-05-13:midday",
      "owner-slot:2030-05-12:call:11:00",
      "calendar-hold:h1",
    ]);
  });
  it("filters public event dates from the live availability projection", async () => {
    const template = await createTemplate(client, { name: "Synthetic webinar", type: "webinar", origin: "git", sourcePath: "workflow-templates/webinar.yaml", sourceRevision: "test-sha",taskDefinitions: [] });
    const created = await invoke("POST", "/api/cards", {
      templateId: template.id,
      title: "Synthetic public event",
      anchorDate: "2030-05-13",
    });
    assert.equal(created.statusCode, 201, created.body);
    const testCard = parse(created).card;
    await saveCalendarOverlaySettings(client, { connectionId: "synthetic-calendar" }, "calendar-test");
    setOwnerCalendarProviderClientsForTests({
      readSecret: async () => "synthetic-machine-token",
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/agent/token")) return Response.json({ access_token: "synthetic-google-token" });
        if (url.includes("googleapis.com/calendar/v3/calendars/")) return Response.json({ items: [] });
        return new Response("Not found", { status: 404 });
      },
    });
    try {
      const response = await invoke("GET", "/api/calendar-items/overlays", undefined, {}, {
        from: "2030-05-13",
        to: "2030-05-14",
        includeAll: "false",
      });
      assert.equal(response.statusCode, 200, response.body);
      const body = parse(response);
      assert.equal(body.sources["owner-calendar"].state, "connected");
      assert.ok(!body.items.some((item: any) => item.id.startsWith("owner-slot:2030-05-13:")));
      assert.ok(body.items.some((item: any) => item.id === "owner-slot:2030-05-14:midday"));
    } finally {
      await deleteCardCascade(client, testCard.id, testCard.version, "calendar-test");
      await saveCalendarOverlaySettings(client, { connectionId: "" }, "calendar-test");
      setOwnerCalendarProviderClientsForTests({ readSecret: async () => "", fetch: globalThis.fetch });
    }
  });
  it("does not leak before auth and projects event cards and podcast episodes, each linked to its entity", async () => {
    process.env.SKIP_AUTH = "false";
    assert.equal(
      (await invoke("GET", "/api/calendar-items", undefined, {}, { from: "2030-05-01", to: "2030-05-31" })).statusCode,
      401,
    );
    await createUserWithId(client, "calendar-operator", { name: "Calendar operator", email: "calendar-operator@example.test", role: "operator" });
    const auth = { authorization: `Bearer ${await humanBearer(client, "calendar-operator")}` };
    process.env.SKIP_AUTH = "true";
    const webinar = await createTemplate(client, { name: "Webinar", type: "webinar", origin: "git", sourcePath: "workflow-templates/webinar.yaml", sourceRevision: "test-sha",taskDefinitions: [] });
    const newsletter = await createTemplate(client, { name: "Newsletter", type: "newsletter", taskDefinitions: [] });
    const podcast = await createTemplate(client, { name: "Podcast", type: "podcast", origin: "git", sourcePath: "workflow-templates/podcast.yaml", sourceRevision: "test-sha",taskDefinitions: [] });
    const card = async (templateId: string, title: string, anchorDate: string, people?: string[]) =>
      parse(await invoke("POST", "/api/cards", { templateId, title, anchorDate, ...(people ? { people } : {}) })).card;
    const event = await card(webinar.id, "Synthetic GraphRAG talk", "2030-05-30", ["Ada Example"]);
    await card(newsletter.id, "Synthetic weekly issue", "2030-05-10");
    await card(podcast.id, "Synthetic podcast card", "2030-05-11");
    const episode = await createPodcastEpisode(client, {
      title: "Synthetic Episode", guests: [{ name: "Grace Sample" }], status: "booked",
      recordingDate: "2030-05-11", releaseDate: "2030-05-25",
    });
    await createPodcastEpisode(client, {
      title: "Synthetic Cancelled", guests: [{ name: "Gone Guest" }], status: "cancelled", recordingDate: "2030-05-12",
    });
    process.env.SKIP_AUTH = "false";
    const r = await invoke("GET", "/api/calendar-items", undefined, auth, { from: "2030-05-01", to: "2030-05-31" });
    assert.equal(r.statusCode, 200, r.body);
    // Only the event Card and the episode's two dates: newsletter and podcast
    // Cards show through their issue and episode, a cancelled episode not at all.
    assert.deepEqual(parse(r).items, [
      {
        id: `podcast-recording:${episode.id}`, kind: "podcast-recording", kindLabel: "Podcast recording",
        title: "Synthetic Episode · Grace Sample", date: "2030-05-11", status: "booked",
        entity: { type: "podcast-episode", id: episode.id }, href: `/podcast?episodeId=${episode.id}`,
      },
      {
        id: `podcast-release:${episode.id}`, kind: "podcast-release", kindLabel: "Podcast release",
        title: "Synthetic Episode · Grace Sample", date: "2030-05-25", status: "booked",
        entity: { type: "podcast-episode", id: episode.id }, href: `/podcast?episodeId=${episode.id}`,
      },
      {
        id: `card:${event.id}`, kind: "webinar", kindLabel: "Webinar", title: "Synthetic GraphRAG talk · Ada Example",
        date: "2030-05-30", status: "preparation", entity: { type: "card", id: event.id }, href: `/cards?cardId=${event.id}`,
      },
    ]);
    // Ascension Day: the upcoming webinar is flagged.
    assert.ok(parse(r).alerts.some((a: any) => a.reasonCode === "public-holiday-overlap" && a.affectedIds.includes(`card:${event.id}`)));
    // The calendar stores nothing: there is no create, edit or delete.
    assert.equal((await invoke("POST", "/api/calendar-items", { title: "Standalone" }, auth)).statusCode, 405);
    assert.equal((await invoke("PUT", `/api/calendar-items/card:${event.id}`, {}, auth)).statusCode, 404);
    process.env.SKIP_AUTH = "true";
  });
  it("projects a rescheduled podcast from its confirmed hold across calendar and newsletter reads", async () => {
    const oldDate = "2026-12-10";
    const date = "2027-01-07";
    const holdId = "hold_rescheduled-podcast";
    const startIso = `${date}T11:30:00Z`;
    const endIso = `${date}T12:30:00Z`;
    const template = await createTemplate(client, {
      name: "Podcast", type: "podcast", origin: "git", sourcePath: "workflow-templates/podcast.yaml",
      sourceRevision: "test-sha", taskDefinitions: [],
    });
    const created = await invoke("POST", "/api/cards", { templateId: template.id, title: "Synthetic reschedule", anchorDate: date });
    assert.equal(created.statusCode, 201, created.body);
    const cardId = parse(created).card.id;
    const episode = await createPodcastEpisode(client, {
      title: "Synthetic reschedule", guests: [{ name: "Sample Guest", email: "guest@example.test" }],
      status: "booked", cardId, recordingHoldId: holdId, recordingDate: oldDate,
      recordingStartIso: `${oldDate}T11:30:00Z`, recordingEndIso: `${oldDate}T12:30:00Z`,
      recordingEventStatus: "proposed", releaseDate: "2027-01-20",
    });
    const key = { PK: `CALHOLD#${holdId}`, SK: `CALHOLD#${holdId}` };
    const hold = {
      ...key, id: holdId, cardId, generation: 2, status: "confirmed",
      date, time: "12:30", startIso, endIso, timeZone: "Europe/Berlin", durationMinutes: 60,
      policy: { windows: { midday: "12:30" } },
      renderValues: { title: "Synthetic reschedule", date: oldDate },
      proposedAt: `${oldDate}T11:30:00Z`,
      acceptanceBaseline: { startIso: `${oldDate}T11:25:00Z` },
      guestEmails: ["guest@example.test"], googleEventIds: { owner: "synthetic-accepted-invite" },
    };
    await client.send(new PutCommand({ TableName: TABLE_CALENDAR, Item: hold }));
    const itemsOn = async (day: string) => {
      const response = await invoke("GET", "/api/calendar-items", undefined, {}, { from: day, to: day });
      assert.equal(response.statusCode, 200, response.body);
      return parse(response).items.filter((item: { entity: { id: string } }) =>
        item.entity.id === episode.id || item.entity.id === cardId);
    };
    const holdsResponse = await invoke("GET", "/api/calendar-holds", undefined, {}, { from: date, to: date });
    assert.equal(holdsResponse.statusCode, 200, holdsResponse.body);
    const holds = parse(holdsResponse).holds.filter((item: { id: string }) => item.id === holdId);
    const recordingKey = `podcast-recording:${episode.id}`;
    const newsletterEventsOn = async (day: string) =>
      (await loadNewsletterEvents(client, day, day)).filter((event) => event.key === recordingKey);
    assert.deepEqual({
      oldRecordings: (await itemsOn(oldDate)).map((item: { id: string }) => item.id),
      recordings: (await itemsOn(date)).map(({ id, date, startsAt, endsAt, linkedHoldId, timeStatus }: Record<string, string>) =>
        ({ id, date, startsAt, endsAt, linkedHoldId, timeStatus })),
      holdStatuses: holds.map((item: { status: string }) => item.status),
      oldNewsletterEvents: (await newsletterEventsOn(oldDate)).map((event) => event.key),
      newsletterLines: buildEventLines(await newsletterEventsOn(date)),
    }, {
      oldRecordings: [],
      recordings: [{ id: recordingKey, date, startsAt: startIso, endsAt: endIso, linkedHoldId: holdId, timeStatus: "confirmed" }],
      holdStatuses: ["confirmed"],
      oldNewsletterEvents: [],
      newsletterLines: ["Thu, January 7 · 12:30 PM CET · Podcast live stream | Synthetic reschedule | https://datatalks.club/events.html | with Sample Guest"],
    });
    assert.equal((await itemsOn("2027-01-20"))[0]?.kind, "podcast-release");

    await createPodcastEpisode(client, {
      title: "Synthetic tentative recording", guests: [], status: "booked",
      recordingDate: oldDate, recordingStartIso: `${oldDate}T11:30:00Z`, recordingEventStatus: "proposed",
    });
    const issue = buildNewsletterIssue({
      kind: "weekly", issueNumber: 900, publicationDate: "2026-12-03", status: "drafting",
      slots: { primary: {}, secondary: {} },
    }, "calendar-test");
    await createNewsletterIssue(client, issue);
    const draftPath = `/api/newsletter-issues/${issue.id}/draft`;
    const draft = await invoke("POST", draftPath);
    assert.equal(draft.statusCode, 201, draft.body);
    const check = await invoke("GET", `${draftPath}/events/check`);
    assert.equal(check.statusCode, 200, check.body);
    assert.equal(parse(check).eventsCheck.ok, true);
    assert.deepEqual(parse(check).eventsCheck.missing, []);
    assert.deepEqual(parse(check).eventsCheck.excluded.map(({ title }: { title: string }) => title), [
      "Synthetic tentative recording",
    ]);
    const preview = await invoke("POST", `${draftPath}/events/fill`, { dryRun: true });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(parse(preview).after, "");
    assert.equal(parse(preview).dryRun, true);
    assert.deepEqual(parse(await invoke("GET", draftPath)).draft, parse(draft).draft);
    assert.deepEqual((await client.send(new GetCommand({ TableName: TABLE_CALENDAR, Key: key }))).Item, hold);
    assert.deepEqual(await getPodcastEpisode(client, episode.id), episode);
  });
  it("validates the range and holiday year edges", async () => {
    assert.equal(
      (
        await invoke(
          "GET",
          "/api/calendar-items",
          undefined,
          {},
          { from: "2020-01-01", to: "2026-01-01" },
        )
      ).statusCode,
      400,
    );
    assert.ok(
      holidaySnapshot("2028-06-17", "2028-06-17").some(
        (h) => h.startDate === "2028-06-17",
      ),
    );
    assert.ok(
      holidaySnapshot("2026-12-30", "2027-01-03").some(
        (h) => h.startDate === "2026-12-23" && h.endDate === "2027-01-02",
      ),
    );
  });
  it("publishes a persistent holiday generation atomically and retains LKG on refresh failure", async () => {
    let response = await invoke("POST", "/api/calendar-items/holidays/sync");
    assert.equal(response.statusCode, 200, response.body);
    const first = parse(response);
    response = await invoke(
      "GET",
      "/api/calendar-items",
      undefined,
      {},
      { from: "2028-06-01", to: "2028-06-30" },
    );
    const before = parse(response);
    assert.equal(before.holidayMetadata.generationId, first.generationId);
    assert.equal(before.holidayMetadata.persistent, true);
    assert.ok(
      before.holidays.some(
        (h: any) =>
          h.startDate === "2028-06-17" &&
          h.officialSourceUrl.startsWith("https://gesetze.berlin.de/"),
      ),
    );
    setHolidaySyncFailureForTests(2);
    response = await invoke("POST", "/api/calendar-items/holidays/sync");
    assert.equal(response.statusCode, 503);
    setHolidaySyncFailureForTests(null);
    response = await invoke(
      "GET",
      "/api/calendar-items",
      undefined,
      {},
      { from: "2028-06-01", to: "2028-06-30" },
    );
    assert.equal(
      parse(response).holidayMetadata.generationId,
      first.generationId,
    );
  });
  it("rejects incomplete statutory and school generations without moving the LKG pointer", async () => {
    const before = await readHolidayGeneration(client),
      complete = builtInHolidayGeneration(),
      withoutPublic = {
        ...complete,
        occurrences: complete.occurrences.filter(
          (h) => h.startDate !== "2028-06-17",
        ),
      };
    await assert.rejects(
      () => persistHolidayGeneration(client, withoutPublic),
      /incomplete|17 June/,
    );
    assert.equal(
      (await readHolidayGeneration(client))?.generationId,
      before?.generationId,
    );
    const school = complete.occurrences.find(
      (h) => h.kind === "berlin-school-holiday",
    )!;
    await assert.rejects(
      () =>
        persistHolidayGeneration(client, {
          ...complete,
          occurrences: complete.occurrences.filter((h) => h !== school),
        }),
      /incomplete/,
    );
    assert.equal(
      (await readHolidayGeneration(client))?.generationId,
      before?.generationId,
    );
  });
  it("shows a weekly issue with primary and secondary slots as one calendar item", async () => {    const issue = buildNewsletterIssue({
      kind: "weekly",
      publicationDate: "2027-04-12",
      issueNumber: 402,
      status: "planned",
      slots: { primary: { sponsor: "Synthetic Alpha" }, secondary: {} },
      cardId: "calendar-one-item-card",
    }, "calendar-one-item-test");
    await client.send(new PutCommand({ TableName: TABLE_NEWSLETTER_SLOTS, Item: issueItem(issue) }));
    const response = await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: "2027-04-12", to: "2027-04-12" });
    const items = parse(response).items.filter((i: any) => i.provider === "newsletter-issues-readonly");
    assert.equal(items.length, 1);
    assert.equal(items[0].label, "Weekly #402 · Synthetic Alpha");
    assert.equal(items[0].href, "/cards?cardId=calendar-one-item-card");
    assert.equal(items[0].isAvailableSlot, false);
    assert.equal(items[0].newsletter.openSlots, 1);
    const booked = newsletterOverlayItem({ ...issue, slots: { ...issue.slots, secondary: { sponsor: "Synthetic Beta" } } });
    assert.equal(booked.label, "Weekly #402 · Synthetic Alpha + Synthetic Beta");
    assert.equal(booked.href, "/cards?cardId=calendar-one-item-card");
    assert.equal(booked.isAvailableSlot, false);
    const open = newsletterOverlayItem({ ...issue, cardId: undefined, slots: { primary: {}, secondary: {} } });
    assert.equal(open.label, "Weekly #402 · open");
    assert.equal(open.href, `/newsletter?issueId=${encodeURIComponent(issue.id)}`);
    assert.equal(open.isAvailableSlot, true);
    assert.deepEqual(issue.slots, { primary: { sponsor: "Synthetic Alpha" }, secondary: {} }, "projection leaves stored slot records unchanged");
  });
  it("offers an open newsletter issue in the school holidays as a free slot with no alert", async () => {
    // 2027-03-22 is in the Berlin Easter school holidays and is not a public holiday.
    const date = "2027-03-22";
    const issue = buildNewsletterIssue({
      kind: "weekly",
      publicationDate: date,
      issueNumber: 399,
      status: "planned",
      slots: { primary: {}, secondary: {} },
    }, "calendar-school-holiday-issue");
    await client.send(new PutCommand({ TableName: TABLE_NEWSLETTER_SLOTS, Item: issueItem(issue) }));
    const overlays = parse(await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: date, to: date }));
    const items = overlays.items.filter((i: any) => i.provider === "newsletter-issues-readonly");
    assert.equal(items.length, 1);
    assert.equal(items[0].label, "Weekly #399 · open");
    assert.equal(items[0].status, "planned");
    assert.equal(items[0].isAvailableSlot, true);
    assert.equal(items[0].newsletter.openSlots, 2);
    const calendar = parse(await invoke("GET", "/api/calendar-items", undefined, {}, { from: date, to: date }));
    assert.deepEqual(calendar.holidays.map((h: any) => h.kind), ["berlin-school-holiday"]);
    assert.ok(!calendar.alerts.some((a: any) => a.affectedIds.some((id: string) => id.includes(issue.id))), "a newsletter issue raises no holiday alert");
  });
  it("collapses canonically linked active holds and linked course launch cards", async () => {
    const holds: any[] = [
      { id: "linked-confirmed", date: "2027-04-12", status: "confirmed", title: "Same event", window: "evening", startIso: "2027-04-12T17:00:00+02:00", endIso: "2027-04-12T18:00:00+02:00" },
      { id: "linked-tentative", date: "2027-04-12", status: "tentative", title: "Same event", window: "evening", startIso: "2027-04-12T17:00:00+02:00", endIso: "2027-04-12T18:00:00+02:00" },
      { id: "unlinked-confirmed", date: "2027-04-12", status: "confirmed", title: "Same event", window: "evening", startIso: "2027-04-12T17:00:00+02:00", endIso: "2027-04-12T18:00:00+02:00" },
    ];
    const holdItems = (await calendarHoldOverlay(holds).project("2027-04-12", "2027-04-12")).items;
    assert.equal(holdItems[0].label, "Same event · 17:00-18:00");
    const entries: any[] = [
      { id: "podcast-recording:episode-1", date: "2027-04-12", linkedHoldId: "linked-confirmed" },
      { id: "podcast-recording:episode-2", date: "2027-04-12", linkedHoldId: "linked-tentative" },
      { id: "card:unrelated", date: "2027-04-12", title: "Same event" },
    ];
    const marked = markDuplicateCalendarHolds(holdItems, holds, entries);
    assert.equal(marked.find((item) => item.id === "calendar-hold:linked-confirmed")?.displayDuplicateOf, "podcast-recording:episode-1");
    assert.equal(marked.find((item) => item.id === "calendar-hold:linked-tentative")?.displayDuplicateOf, "podcast-recording:episode-2");
    assert.equal(marked.find((item) => item.id === "calendar-hold:unlinked-confirmed")?.displayDuplicateOf, undefined);

    const cards: any[] = [
      { id: "course-linked", templateId: "course-template", anchorDate: "2027-04-12" },
      { id: "webinar-linked", templateId: "webinar-template", anchorDate: "2027-04-12", linkedFrom: [{ cardId: "course-linked", taskId: "task-1" }] },
      { id: "course-unrelated", templateId: "course-template", anchorDate: "2027-04-12" },
      { id: "webinar-unrelated", templateId: "webinar-template", anchorDate: "2027-04-12" },
    ];
    const templates = new Map([
      ["course-template", { id: "course-template", type: "course" }],
      ["webinar-template", { id: "webinar-template", type: "webinar" }],
    ]);
    const cardEntries: any[] = [
      { id: "card:course-linked", date: "2027-04-12" },
      { id: "card:webinar-linked", date: "2027-04-12" },
      { id: "card:course-unrelated", date: "2027-04-12", title: "Same title" },
      { id: "card:webinar-unrelated", date: "2027-04-12", title: "Same title" },
    ];
    const result = markCourseLaunchDuplicates(cardEntries, cards, templates as any, [{ sourceCardId: "course-linked", targetCardId: "webinar-linked" }]);
    assert.equal(result.find((entry) => entry.id === "card:course-linked")?.displayDuplicateOf, "card:webinar-linked");
    assert.equal(result.find((entry) => entry.id === "card:course-unrelated")?.displayDuplicateOf, undefined);
    assert.equal(cardEntries[0].displayDuplicateOf, undefined, "display metadata does not mutate source entries");
  });
  it("projects newsletter records read-only and reopens changed dismissed alerts", async () => {
    await createNewsletterIssue(client, buildNewsletterIssue({
      kind: "weekly",
      publicationDate: "2027-04-05",
      issueNumber: 401,
      status: "cancelled",
      slots: { primary: {}, secondary: {} },
    }, "calendar-overlay-test"));
    let response = await invoke(
      "GET",
      "/api/calendar-items/overlays",
      undefined,
      {},
      { from: "2027-04-01", to: "2027-04-30" },
    );
    assert.ok(
      parse(response).items.some(
        (i: any) =>
          i.label === "Weekly #401" &&
          i.provider === "newsletter-issues-readonly",
      ),
    );
    assert.deepEqual(parse(response).sources["newsletter-issues-readonly"], { state: "connected" });
    assert.ok(parse(response).sources["owner-calendar"].state);
    // A past range still shows newsletter issues but never reads the owner's calendar.
    // Calendar holds are DataOps-owned, so their layer is present in every range.
    response = await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: "2020-01-01", to: "2020-01-31" });
    assert.deepEqual(Object.keys(parse(response).sources), ["newsletter-issues-readonly", "calendar-holds"]);
    assert.ok(!parse(response).items.some((i: any) => i.isAvailableSlot && i.provider === "owner-calendar"));
    const template = await createTemplate(client, { name: "Workshop", type: "workshop", origin: "git", sourcePath: "workflow-templates/workshop.yaml", sourceRevision: "test-sha",taskDefinitions: [] });
    // Whit Monday 2030, a Berlin public holiday.
    const card = parse(await invoke("POST", "/api/cards", { templateId: template.id, title: "Dismissible synthetic", anchorDate: "2030-06-10" })).card;
    const alerts = async () => parse(await invoke("GET", "/api/calendar-items", undefined, {}, { from: "2030-06-01", to: "2030-12-31" })).alerts
      .filter((a: any) => a.affectedIds.includes(`card:${card.id}`));
    const [alert] = await alerts();
    assert.equal(alert.reasonCode, "public-holiday-overlap");
    await invoke("POST", `/api/calendar-items/alerts/${encodeURIComponent(alert.fingerprint)}/dismiss`);
    assert.deepEqual(await alerts(), []);
    // Moving the card onto Christmas raises the alert again.
    const moved = await invoke("PUT", `/api/cards/${card.id}`, { expectedVersion: card.version, anchorDate: "2030-12-25" });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal((await alerts()).length, 1);
  });
  it("overlays accept duration and window and reject invalid values", async () => {
    const ok = await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: "2027-04-12", to: "2027-04-12", duration: "90", window: "evening" });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(parse(ok).durationMinutes, 90);
    assert.equal(parse(ok).window, "evening");
    const def = await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: "2027-04-12", to: "2027-04-12" });
    assert.equal(parse(def).durationMinutes, 60);
    assert.equal(parse(def).window, "any");
    assert.equal((await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: "2027-04-12", to: "2027-04-12", duration: "0" })).statusCode, 400);
    assert.equal((await invoke("GET", "/api/calendar-items/overlays", undefined, {}, { from: "2027-04-12", to: "2027-04-12", window: "night" })).statusCode, 400);
  });
  it("ships week/month UI, independent layers, accessible status, and API seam", async () => {
    const frontend = path.resolve(__dirname, "../../frontend"),
      html = await fs.readFile(path.join(frontend, "index.html"), "utf8"),
      app = await fs.readFile(path.join(frontend, "src/surfaces/planning.js"), "utf8");
    assert.match(html, /data-workspace-view="calendar"/);
    assert.match(app, /Europe\/Berlin/);
    assert.match(app, /iso-week/);
    for (const id of ["data-view", "data-type", "data-layer", "data-alerts", "data-calendar"])
      assert.ok(app.includes(id));
    assert.match(app, /\/api\/calendar-items/);
  });
  it("exposes GET and PUT /api/calendar-items/settings for overlay configuration", async () => {
    let response = await invoke("GET", "/api/calendar-items/settings");
    assert.equal(response.statusCode, 200);
    const initial = parse(response);
    assert.ok(initial.settings);
    assert.equal(initial.settings.connectionId, "");
    assert.equal(initial.settings.filterLunch, true);
    assert.ok(Array.isArray(initial.connections));
    // Call-slot Calendly parity defaults: 12 h notice, 60-day horizon, no buffers.
    assert.equal(initial.settings.callMinimumNoticeMinutes, 720);
    assert.equal(initial.settings.callHorizonDays, 60);
    assert.equal(initial.settings.callBufferBeforeMinutes, 0);
    assert.equal(initial.settings.callBufferAfterMinutes, 0);

    response = await invoke("PUT", "/api/calendar-items/settings", {
      connectionId: "work-calendar",
      filterLunch: false,
      filterBusy: true,
      customKeywords: ["dentist", "haircut"],
      callMinimumNoticeMinutes: 90,
      callHorizonDays: 30,
      callBufferBeforeMinutes: 5,
      callBufferAfterMinutes: 10,
    });
    assert.equal(response.statusCode, 200);
    const updated = parse(response).settings;
    assert.equal(updated.connectionId, "work-calendar");
    assert.equal(updated.filterLunch, false);
    assert.equal(updated.filterBusy, true);
    assert.deepEqual(updated.customKeywords, ["dentist", "haircut"]);
    assert.equal(updated.callMinimumNoticeMinutes, 90);
    assert.equal(updated.callHorizonDays, 30);
    assert.equal(updated.callBufferBeforeMinutes, 5);
    assert.equal(updated.callBufferAfterMinutes, 10);

    response = await invoke("GET", "/api/calendar-items/settings");
    assert.equal(response.statusCode, 200);
    const persisted = parse(response).settings;
    assert.equal(persisted.connectionId, "work-calendar");
    assert.equal(persisted.filterLunch, false);
    assert.equal(persisted.filterBusy, true);
    assert.deepEqual(persisted.customKeywords, ["dentist", "haircut"]);
    assert.equal(persisted.callMinimumNoticeMinutes, 90);
    assert.equal(persisted.callHorizonDays, 30);
    assert.equal(persisted.callBufferBeforeMinutes, 5);
    assert.equal(persisted.callBufferAfterMinutes, 10);

    // A PUT without the call fields (e.g. the portal settings form) keeps them.
    response = await invoke("PUT", "/api/calendar-items/settings", { filterBusy: false });
    assert.equal(response.statusCode, 200);
    const preserved = parse(response).settings;
    assert.equal(preserved.filterBusy, false);
    assert.equal(preserved.callMinimumNoticeMinutes, 90);
    assert.equal(preserved.callHorizonDays, 30);
    assert.equal(preserved.callBufferBeforeMinutes, 5);
    assert.equal(preserved.callBufferAfterMinutes, 10);
  });
});

function setOwnerCalendarProviderClientsForTests(value: Parameters<typeof setOwnerCalendarClients>[0]) { setOwnerCalendarClients({ ...value, ...(value.fetch ? { fetch: withOwnerAvailability(value.fetch) } : {}) }); }

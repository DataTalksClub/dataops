import { withOwnerAvailability } from './helpers/owner-availability';
import { before, after, describe, it } from "node:test";
import assert from "node:assert";
import { PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/handler";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";
import { getClient } from "../src/db/client";
import { createCard, getCard } from "../src/db/cards";
import { templateLink } from "./helpers/cardTemplate";
import { createTemplate, instantiateTemplate } from "../src/db/templates";
import { createTask, getTask, listTasksByCard } from "../src/db/tasks";
import { TABLE_CARDS, TABLE_PODCAST_EPISODES } from "../src/db/tableNames";
import { buildHold } from "../src/calendar/holds";
import { getCalendarHold, listCalendarHolds, putCalendarHold } from "../src/db/calendarHolds";
import { handlePodcastEpisodeRoutes } from "../src/routes/podcastEpisodes";
import { executeEpisodeDeletion } from '../src/podcast/episodeDeletion';
import { getPodcastEpisode } from '../src/db/podcastEpisodes';
import { createPerson } from '../src/db/people';
import { setPublicGuestProfileFetchForTests } from '../src/podcast/guestSlugs';
import { EPISODE_STAGES, statusFromCard } from "../src/podcast/cardStatus";
import { addDays, isoWeekday, takenRecordingDates } from "../src/podcast/recordingSlots";
import { berlinToday, setOwnerCalendarProviderClientsForTests as setOwnerCalendarClients } from "../src/calendar/ownerCalendarOverlay";
import { saveCalendarOverlaySettings } from "../src/db/calendar";
import { loadRecordingOccupancy } from "../src/podcast/resolveRecordingSlot";

/** Synthetic stage Task refs; the Template, not the code, says which Task marks which stage. */
const STAGE_REFS = Object.fromEntries(EPISODE_STAGES.map((stage) => [stage, `synthetic-${stage}-step`])) as Record<(typeof EPISODE_STAGES)[number], string>;

const invoke = (method: string, path: string, body?: unknown, query: Record<string, string> = {}) =>
  handler(
    { httpMethod: method, path, headers: {}, queryStringParameters: query, body: body === undefined ? null : JSON.stringify(body) },
    {},
  );
const data = (response: any) => JSON.parse(response.body);
const booked = {
  title: "Synthetic Systems Thinking",
  guests: [{ name: "Ada Example", slug: "adaexample" }],
  recordingDate: "2027-05-03",
  status: "booked",
};

describe("podcast episodes", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
  });
  after(stopLocal);

  it("creates, reads, filters, updates with versions, and deletes", async () => {
    const created = await invoke("POST", "/api/podcast-episodes", booked);
    assert.equal(created.statusCode, 201, created.body);
    const episode = data(created);
    assert.equal(episode.version, 1);
    const published = data(await invoke("POST", "/api/podcast-episodes", {
      season: 30,
      episode: 1,
      title: "Synthetic Published Episode",
      guests: [{ name: "Grace Sample" }],
      releaseDate: "2027-01-15",
      releaseAssignmentStatus: "final",
      status: "published",
      publication: { spotify: { publicVerifiedAt: "2026-01-15T09:00:00Z", episodeUrl: "https://open.spotify.com/episode/synthetic" } },
      websiteSlug: "synthetic-published-episode",
      links: { youtube: "https://www.youtube.com/watch?v=synthetic" },
    }));

    const all = data(await invoke("GET", "/api/podcast-episodes"));
    assert.deepEqual(all.items.map((item: any) => item.id), [published.id, episode.id]);
    assert.equal(all.items[0].card, null);
    assert.deepEqual(
      data(await invoke("GET", "/api/podcast-episodes", undefined, { status: "booked" })).items.map((item: any) => item.id),
      [episode.id],
    );
    assert.deepEqual(
      data(await invoke("GET", "/api/podcast-episodes", undefined, { season: "30" })).items.map((item: any) => item.id),
      [published.id],
    );
    assert.deepEqual(
      data(await invoke("GET", "/api/podcast-episodes", undefined, { from: "2027-04-01", to: "2027-06-30" })).items.map((item: any) => item.id),
      [episode.id],
    );
    assert.equal((await invoke("GET", "/api/podcast-episodes", undefined, { status: "aired" })).statusCode, 400);
    assert.equal((await invoke("GET", "/api/podcast-episodes", undefined, { from: "2027-02-30" })).statusCode, 400);

    const updated = await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: 1, status: "recorded", notes: "Synthetic note" });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(data(updated).status, "recorded");
    assert.equal(data(updated).title, booked.title);
    assert.equal((await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: 1, status: "edited" })).statusCode, 409);
    const cleared = data(await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: 2, notes: null }));
    assert.equal(cleared.notes, undefined);
    assert.equal(data(await invoke("GET", `/api/podcast-episodes/${episode.id}`)).version, 3);

    assert.equal((await invoke("DELETE", `/api/podcast-episodes/${episode.id}`, { version: 2 })).statusCode, 409);
    assert.equal((await invoke("DELETE", `/api/podcast-episodes/${episode.id}`, { version: 3, yes: true })).statusCode, 409);
    const cancelled = data(await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: 3, status: "cancelled" }));
    const result = await executeEpisodeDeletion(client, (await getPodcastEpisode(client, episode.id))!, {
      [episode.id]: {
        version: cancelled.version,
        evidence: "synthetic identity confirmation",
        title: booked.title,
        guests: booked.guests.map(g => g.name),
        recordingDate: booked.recordingDate,
      },
    });
    assert.equal(result.deleted, true);
    for (const query of [{}, { status: "cancelled" }]) {
      assert.ok(!data(await invoke("GET", "/api/podcast-episodes", undefined, query)).items.some((item: any) => item.id === episode.id));
    }
    assert.equal((await invoke("GET", `/api/podcast-episodes/${episode.id}`)).statusCode, 404);
  });

  it("validates fields", async () => {
    const reject = async (body: Record<string, unknown>, message: RegExp) => {
      const response = await invoke("POST", "/api/podcast-episodes", { ...booked, ...body });
      assert.equal(response.statusCode, 400, response.body);
      assert.match(data(response).error, message);
    };
    await reject({ status: "aired" }, /status/);
    await reject({ season: 0 }, /season/);
    await reject({ recordingDate: "2027-13-01" }, /recordingDate/);
    await reject({ guests: [{ slug: "nameless" }] }, /guests/);
    await reject({ guests: [], title: undefined }, /title or at least one guest/);
    await reject({ links: { youtube: "http://insecure.example" } }, /link/);
    await reject({ links: { myspace: "https://example.com" } }, /link/);
    await reject({ websiteSlug: "Not A Slug" }, /websiteSlug/);
    await reject({ short: "   " }, /short/);
    await reject({ description: "x".repeat(5001) }, /description/);
    await reject({ topics: ["ok", "  "] }, /topics/);
    await reject({ duration: "1 hour" }, /duration/);
    await reject({ imageUrl: "http://insecure.example/cover.jpg" }, /imageUrl/);
    await reject({ transcript: [{ header: "Hi", line: "both shapes" }] }, /transcript/);
    await reject({ transcript: [{ line: "  " }] }, /transcript/);
    await reject({ transcript: "not an array" }, /transcript/);
    await reject({ clips: [{ name: "Clip" }] }, /clips/);
    await reject({ resources: [{ name: "Tool" }] }, /resources/);
    await reject({ unexpected: true }, /Unknown field/);
    await reject({ version: 4 }, /system-owned/);
  });

  it("stores page content for the website page and keeps list items light", async () => {
    const page = {
      short: "Synthetic Short",
      description: "A synthetic episode description.",
      intro: "A synthetic episode intro.",
      topics: ["synthetic", "systems"],
      duration: "PT01H02M03S",
      imageUrl: "https://example.com/cover.jpg",
      transcript: [{ header: "Intro" }, { line: "Hello.", sec: 3, time: "0:03", who: "Ada Example" }],
      clips: [{ name: "Intro", startOffset: 0, endOffset: 3 }],
      resources: [{ name: "Synthetic Tool", type: "tool", url: "https://example.com/tool" }],
    };
    const created = data(await invoke("POST", "/api/podcast-episodes", { ...booked, ...page }));
    assert.equal(created.version, 1);
    const read = data(await invoke("GET", `/api/podcast-episodes/${created.id}`));
    assert.deepEqual(read.transcript, page.transcript);
    assert.deepEqual(read.clips, page.clips);
    assert.deepEqual(read.resources, page.resources);
    assert.deepEqual(read.topics, page.topics);
    assert.equal(read.duration, page.duration);
    const listed = data(await invoke("GET", "/api/podcast-episodes"));
    const summarized = listed.items.find((item: any) => item.id === created.id);
    assert.equal(summarized.short, "Synthetic Short");
    assert.equal(summarized.description, "A synthetic episode description.");
    for (const heavy of ["transcript", "clips", "resources", "intro"])
      assert.ok(!(heavy in summarized), `${heavy} is not listed`);
    const cleared = data(await invoke("PUT", `/api/podcast-episodes/${created.id}`, { version: 1, topics: null, transcript: null }));
    assert.equal(cleared.topics, undefined);
    assert.equal(cleared.transcript, undefined);
  });

  it("refuses duplicate website slugs, schedule rows, and episode numbers", async () => {
    const first = data(await invoke("POST", "/api/podcast-episodes", {
      ...booked,
      season: 31,
      episode: 2,
      releaseDate: "2027-05-07",
      releaseAssignmentStatus: "provisional",
      websiteSlug: "synthetic-duplicate",
      scheduleSourceKey: "schedule-synthetic-1",
    }));
    for (const clash of [
      { websiteSlug: "synthetic-duplicate" },
      { scheduleSourceKey: "schedule-synthetic-1" },
      { season: 31, episode: 2, releaseDate: "2027-05-14", releaseAssignmentStatus: "provisional" },
    ]) {
      const response = await invoke("POST", "/api/podcast-episodes", { ...booked, ...clash });
      assert.equal(response.statusCode, 409, JSON.stringify(clash));
    }
    const other = data(await invoke("POST", "/api/podcast-episodes", {
      ...booked, season: 31, episode: 3, releaseDate: "2027-05-14", releaseAssignmentStatus: "provisional",
    }));
    assert.equal((await invoke("PUT", `/api/podcast-episodes/${other.id}`, {
      version: other.version, episode: 2, releaseAssignmentStatus: "provisional",
    })).statusCode, 409);
    assert.equal((await invoke("PUT", `/api/podcast-episodes/${first.id}`, {
      version: first.version, episode: 2, releaseAssignmentStatus: "provisional", title: "Same Number Kept",
    })).statusCode, 200);
  });

  it("links podcast Cards uniquely, pushes guests and dates, and creates Cards with rollback", async () => {
    const podcastTemplate = await createTemplate(client, {
      name: "Podcast",
      type: "podcast",
      origin: "git",
      sourcePath: "workflow-templates/podcast.yaml",
      sourceRevision: "test-podcast-sha",
      taskDefinitions: [
        { refId: "prep", description: "Prepare questions", offsetDays: -2 },
        { refId: "record", description: "Record", offsetDays: 0 },
      ],
    });
    const newsletterCard = await createCard(client, { ...templateLink(), title: "[Newsletter] Weekly email #400(01MAR 2027) -Sponsor", anchorDate: "2027-03-01", stage: "preparation" });
    const podcastCard = await createCard(client, { ...templateLink(podcastTemplate), title: "Synthetic topic", anchorDate: "2027-06-07", stage: "preparation" });
    const a = data(await invoke("POST", "/api/podcast-episodes", { ...booked, recordingDate: "2027-06-14" }));
    const b = data(await invoke("POST", "/api/podcast-episodes", { ...booked, recordingDate: "2027-06-21" }));
    assert.equal((await invoke("PUT", `/api/podcast-episodes/${a.id}`, { version: a.version, cardId: newsletterCard.id })).statusCode, 422);
    const linked = await invoke("PUT", `/api/podcast-episodes/${a.id}`, { version: a.version, cardId: podcastCard.id });
    assert.equal(linked.statusCode, 200, linked.body);
    assert.equal(data(linked).cardSync, "synced");
    let card = (await getCard(client, podcastCard.id))!;
    assert.equal(card.anchorDate, "2027-06-14");
    assert.deepEqual(card.people, ["Ada Example"]);
    // The Podcast Template authors no card_title, so the Card keeps its title.
    assert.equal(card.title, "Synthetic topic");
    assert.equal((await invoke("PUT", `/api/podcast-episodes/${b.id}`, { version: b.version, cardId: podcastCard.id })).statusCode, 409);
    const byCard = data(await invoke("GET", "/api/podcast-episodes", undefined, { cardId: podcastCard.id }));
    assert.deepEqual(byCard.items.map((item: any) => item.id), [a.id]);
    assert.equal(byCard.items[0].card.id, podcastCard.id);

    const handTask = await createTask(client, {
      description: "Hand-owned release note",
      date: "2027-06-14",
      cardId: podcastCard.id,
    });
    const moved = await invoke("PUT", `/api/podcast-episodes/${a.id}`, {
      version: data(linked).version,
      recordingDate: "2027-06-28",
      guests: [{ name: "Ada Example" }, { name: "Bo Placeholder" }],
    });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(data(moved).cardSync, "synced");
    assert.equal(data(moved).movedTasks, 1);
    assert.equal((await getTask(client, handTask.id))?.date, "2027-06-28");
    card = (await getCard(client, podcastCard.id))!;
    assert.equal(card.anchorDate, "2027-06-28");
    assert.deepEqual(card.people, ["Ada Example", "Bo Placeholder"]);

    const created = await invoke("POST", `/api/podcast-episodes/${b.id}/card`, { version: b.version });
    assert.equal(created.statusCode, 201, created.body);
    const result = data(created);
    assert.equal(result.episode.cardId, result.card.id);
    const newCard = (await getCard(client, result.card.id))!;
    assert.equal(newCard.title, booked.title);
    assert.equal(newCard.anchorDate, "2027-06-21");
    assert.deepEqual(newCard.people, ["Ada Example"]);
    assert.equal((await listTasksByCard(client, newCard.id)).length, 2);
    assert.equal((await invoke("POST", `/api/podcast-episodes/${b.id}/card`, {})).statusCode, 409);

    // Create without recordingDate auto-picks a slot; create-card then succeeds.
    const undated = data(await invoke("POST", "/api/podcast-episodes", { title: "Synthetic Undated", guests: [], status: "booked" }));
    assert.ok(undated.recordingDateAutoSelected);
    assert.ok(undated.recordingDate);
    const undatedCard = await invoke("POST", `/api/podcast-episodes/${undated.id}/card`, { version: undated.version });
    assert.equal(undatedCard.statusCode, 201, undatedCard.body);
    assert.equal(data(undatedCard).card.anchorDate || data(undatedCard).episode.recordingDate, undated.recordingDate);

    const doomed = data(await invoke("POST", "/api/podcast-episodes", { ...booked, title: "Synthetic Doomed Episode", recordingDate: "2027-07-05" }));
    const originalSend = client.send.bind(client);
    (client as any).send = (command: any) => {
      if (command instanceof PutCommand && command.input.TableName === TABLE_PODCAST_EPISODES && command.input.Item?.cardId)
        return Promise.reject(Object.assign(new Error("synthetic race"), { name: "ConditionalCheckFailedException" }));
      return originalSend(command);
    };
    let failed;
    try {
      failed = await handlePodcastEpisodeRoutes(
        `/api/podcast-episodes/${doomed.id}/card`,
        "POST",
        { httpMethod: "POST", path: `/api/podcast-episodes/${doomed.id}/card`, headers: {}, queryStringParameters: {}, body: "{}" },
        client,
      );
    } finally {
      (client as any).send = originalSend;
    }
    assert.equal(failed.statusCode, 409, failed.body);
    const leftovers = await client.send(new ScanCommand({ TableName: TABLE_CARDS, FilterExpression: "title = :title", ExpressionAttributeValues: { ":title": "Synthetic Doomed Episode" } }));
    assert.equal(leftovers.Items?.length, 0);
  });
  it("create-card adopts the episode's unlinked recording hold so the Card carries its time and no second hold appears", async () => {
    const hold = buildHold({ date: "2027-07-05", window: "midday", title: "Synthetic Hold Guest", topic: "Synthetic topic" }, "test-operator");
    await putCalendarHold(client, hold);
    const episode = data(await invoke("POST", "/api/podcast-episodes", { ...booked, title: "Synthetic Hold Episode", recordingDate: "2027-07-05" }));
    const created = await invoke("POST", `/api/podcast-episodes/${episode.id}/card`, { version: episode.version });
    assert.equal(created.statusCode, 201, created.body);
    const result = data(created);
    const card = (await getCard(client, result.card.id))!;
    assert.equal(card.anchorDate, "2027-07-05");
    assert.equal(card.eventTime?.eventKey, hold.id);
    assert.equal(card.eventTime?.startIso, hold.startIso);
    assert.equal(card.eventTime?.status, "proposed");
    assert.equal(result.episode.recordingHoldId, hold.id);
    assert.equal(result.episode.recordingTime, "12:30");
    assert.equal((await getCalendarHold(client, hold.id))!.cardId, card.id);
    const holds = (await listCalendarHolds(client)).filter((h) => h.date === "2027-07-05");
    assert.deepEqual(holds.map((h) => h.id), [hold.id]);
  });

  it("uses stored recording datetime for released and expired holds while keeping active holds authoritative", async () => {
    const template = await createTemplate(client, {
      name: "Podcast hold authority",
      type: "podcast",
      origin: "git",
      sourcePath: "workflow-templates/podcast.yaml",
      sourceRevision: "test-hold-authority-sha",
      taskDefinitions: [{ refId: "prep", description: "Prepare", offsetDays: -1 }],
    });

    // 1. Released stale hold: PUT updates stored recordingDate/Time, and PUT/GET/list all return the stored values.
    const releasedCard = await createCard(client, {
      ...templateLink(template),
      title: "Synthetic Released Hold",
      anchorDate: "2027-07-06",
      stage: "preparation",
    });
    const releasedHold = {
      ...buildHold({ date: "2027-07-06", window: "midday", title: "Synthetic Released Hold", topic: "Synthetic released topic", cardId: releasedCard.id }, "test-operator"),
      status: "released" as const,
      releasedAt: "2027-07-01T10:00:00.000Z",
    };
    await putCalendarHold(client, releasedHold);
    const releasedEpisode = data(await invoke("POST", "/api/podcast-episodes", {
      ...booked,
      title: "Synthetic Released Hold Episode",
      recordingDate: "2027-07-06",
      cardId: releasedCard.id,
    }));
    const updatedRes = await invoke("PUT", `/api/podcast-episodes/${releasedEpisode.id}`, {
      version: releasedEpisode.version,
      recordingDate: "2027-07-13",
      recordingTime: "15:00",
    });
    assert.equal(updatedRes.statusCode, 200, updatedRes.body);
    const updated = data(updatedRes);
    const shown = data(await invoke("GET", `/api/podcast-episodes/${releasedEpisode.id}`));
    const listed = data(await invoke("GET", "/api/podcast-episodes", undefined, { cardId: releasedCard.id })).items[0];
    for (const view of [updated, shown, listed]) {
      assert.equal(view.recordingDate, "2027-07-13");
      assert.equal(view.recordingTime, "15:00");
      assert.equal(view.recordingTimeZone, "Europe/Berlin");
      assert.equal(view.recordingStartIso, undefined);
      assert.equal(view.recordingEndIso, undefined);
      assert.equal(view.recordingEventStatus, "released");
      assert.equal(view.recordingHoldId, releasedHold.id);
    }

    // 2. Expired stale hold: stored actual date is returned without overlaying stale hold time/ISO timestamps.
    const expiredCard = await createCard(client, {
      ...templateLink(template),
      title: "Synthetic Expired Hold",
      anchorDate: "2027-07-14",
      stage: "preparation",
    });
    const expiredHold = {
      ...buildHold({ date: "2027-07-08", window: "midday", title: "Synthetic Expired Hold", topic: "Synthetic expired topic", cardId: expiredCard.id }, "test-operator"),
      status: "expired" as const,
      releasedAt: "2027-07-09T10:00:00.000Z",
    };
    await putCalendarHold(client, expiredHold);
    const expiredEpisode = data(await invoke("POST", "/api/podcast-episodes", {
      ...booked,
      title: "Synthetic Expired Hold Episode",
      recordingDate: "2027-07-14",
      cardId: expiredCard.id,
    }));
    const expiredShown = data(await invoke("GET", `/api/podcast-episodes/${expiredEpisode.id}`));
    assert.equal(expiredShown.recordingDate, "2027-07-14");
    assert.equal(expiredShown.recordingTime, undefined);
    assert.equal(expiredShown.recordingTimeZone, "Europe/Berlin");
    assert.equal(expiredShown.recordingStartIso, undefined);
    assert.equal(expiredShown.recordingEndIso, undefined);
    assert.equal(expiredShown.recordingEventStatus, "expired");
    assert.equal(expiredShown.recordingHoldId, expiredHold.id);

    // 3. Active hold: hold datetime remains authoritative on read and blocks direct recordingDate/Time PUTs.
    const activeCard = await createCard(client, {
      ...templateLink(template),
      title: "Synthetic Active Hold",
      anchorDate: "2027-07-20",
      stage: "preparation",
    });
    const activeHold = buildHold({ date: "2027-07-20", window: "midday", title: "Synthetic Active Hold", topic: "Synthetic active topic", cardId: activeCard.id }, "test-operator");
    await putCalendarHold(client, activeHold);
    const activeEpisode = data(await invoke("POST", "/api/podcast-episodes", {
      ...booked,
      title: "Synthetic Active Hold Episode",
      recordingDate: "2027-07-19",
      cardId: activeCard.id,
    }));
    const activeShown = data(await invoke("GET", `/api/podcast-episodes/${activeEpisode.id}`));
    assert.equal(activeShown.recordingDate, "2027-07-20");
    assert.equal(activeShown.recordingTime, "12:30");
    assert.equal(activeShown.recordingTimeZone, "Europe/Berlin");
    assert.equal(activeShown.recordingStartIso, activeHold.startIso);
    assert.equal(activeShown.recordingEndIso, activeHold.endIso);
    assert.equal(activeShown.recordingEventStatus, "tentative");
    assert.equal(activeShown.recordingHoldId, activeHold.id);

    const blocked = await invoke("PUT", `/api/podcast-episodes/${activeEpisode.id}`, {
      version: activeShown.version,
      recordingDate: "2027-07-22",
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(data(blocked).code, "event_hold_owns_date");
  });

  it("moves with its Card: a ticked stage Task advances the status", async () => {
    // Synthetic Template whose Tasks mark the episode stages.
    const template = await createTemplate(client, {
      name: "Podcast stages",
      type: "podcast",
      origin: "git",
      sourcePath: "workflow-templates/podcast.yaml",
      sourceRevision: "test-podcast-sha",
      taskDefinitions: [
        { refId: "prep", description: "Prepare questions", offsetDays: -2 },
        ...EPISODE_STAGES.map((episodeStage, index) => ({
          refId: STAGE_REFS[episodeStage],
          description: `Synthetic ${episodeStage}`,
          offsetDays: index,
          episodeStage,
        })),
      ],
    });
    const card = await createCard(client, { ...templateLink(template), title: "Synthetic stages", anchorDate: "2027-08-02", stage: "preparation" });
    await instantiateTemplate(client, template.id, card.id, "2027-08-02");
    const episode = data(await invoke("POST", "/api/podcast-episodes", { ...booked, recordingDate: "2027-08-02" }));
    const linked = data(await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: episode.version, cardId: card.id }));
    assert.equal(linked.status, "booked");
    const tasks = await listTasksByCard(client, card.id);
    const tick = async (ref: string) => {
      const task = (await listTasksByCard(client, card.id)).find((item) => item.templateTaskRef === ref)!;
      const done = await invoke("PUT", `/api/tasks/${task.id}`, { expectedVersion: task.version, status: "done" });
      assert.equal(done.statusCode, 200, done.body);
    };
    const status = async () => data(await invoke("GET", `/api/podcast-episodes/${episode.id}`)).status;
    assert.equal(tasks.length, 5);

    await tick("prep");
    assert.equal(await status(), "booked", "a Task that is no stage moves nothing");
    await tick(STAGE_REFS.recorded);
    assert.equal(await status(), "recorded");
    const listed = data(await invoke("GET", "/api/podcast-episodes", undefined, { status: "recorded" }));
    assert.ok(listed.items.some((item: any) => item.id === episode.id), "the status filter reads the derived status");
    await tick(STAGE_REFS.edited);
    assert.equal(await status(), "edited");
    await tick(STAGE_REFS.scheduled);
    assert.equal(await status(), "scheduled");

    const current = data(await invoke("GET", `/api/podcast-episodes/${episode.id}`));
    const noted = await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: current.version, notes: "Synthetic note" });
    assert.equal(data(noted).status, "scheduled", "the PUT answer carries the derived status");
    await tick(STAGE_REFS.published);
    assert.equal(await status(), "published");

    const stored = data(await invoke("GET", `/api/podcast-episodes/${episode.id}`));
    const cancelled = await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: stored.version, status: "cancelled" });
    assert.equal(data(cancelled).status, "cancelled", "a cancelled episode stays cancelled");
  });

  it("lists episodes with their Cards read together, not one episode after another", async () => {
    const template = await createTemplate(client, {
      name: "Podcast list reads", type: "podcast", origin: "git",
      sourcePath: "workflow-templates/podcast-list-reads.yaml", sourceRevision: "test-list-reads-sha",
      taskDefinitions: [{ refId: "record", description: "Record", offsetDays: 0 }],
    });
    const linkedIds: string[] = [];
    for (const recordingDate of ["2028-02-07", "2028-02-14", "2028-02-21"]) {
      const card = await createCard(client, { ...templateLink(template), title: `Synthetic list read ${recordingDate}`, anchorDate: recordingDate, stage: "preparation" });
      const episode = data(await invoke("POST", "/api/podcast-episodes", { ...booked, title: `Synthetic list read ${recordingDate}`, recordingDate }));
      const linked = await invoke("PUT", `/api/podcast-episodes/${episode.id}`, { version: episode.version, cardId: card.id });
      assert.equal(linked.statusCode, 200, linked.body);
      linkedIds.push(episode.id);
    }
    // Card reads are held open briefly so reads issued together overlap.
    let open = 0, most = 0;
    const observed = { send: async (command: any) => {
      if (command.input?.TableName !== TABLE_CARDS) return client.send(command);
      open += 1; most = Math.max(most, open);
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return await client.send(command);
      } finally { open -= 1; }
    } } as unknown as DynamoDBDocumentClient;
    const event = { httpMethod: "GET", path: "/api/podcast-episodes", headers: {}, queryStringParameters: { from: "2028-02-01", to: "2028-02-28" }, body: null };
    const listed = await handlePodcastEpisodeRoutes("/api/podcast-episodes", "GET", event, observed);
    assert.equal(listed.statusCode, 200, listed.body);
    const items = data(listed).items;
    assert.deepEqual(items.map((item: any) => item.id), linkedIds, "the list keeps its order");
    assert.ok(items.every((item: any) => item.card?.title.startsWith("Synthetic list read")));
    assert.ok(most >= linkedIds.length, `the ${linkedIds.length} episodes' Cards are read at the same time (most at once: ${most})`);
  });

  it("derives the furthest stage from the stored status and the done stage Tasks", () => {
    const done = (...refs: string[]) => new Set(refs);
    assert.equal(statusFromCard("booked", STAGE_REFS, done()), "booked");
    assert.equal(statusFromCard("booked", STAGE_REFS, done(STAGE_REFS.recorded)), "recorded");
    assert.equal(statusFromCard("edited", STAGE_REFS, done(STAGE_REFS.recorded)), "edited", "the Card never moves a status back");
    assert.equal(statusFromCard("booked", STAGE_REFS, done(STAGE_REFS.recorded, STAGE_REFS.published)), "published");
    assert.equal(statusFromCard("cancelled", STAGE_REFS, done(STAGE_REFS.recorded)), "cancelled");
    assert.equal(statusFromCard("booked", {}, done(STAGE_REFS.recorded)), "booked", "a Template that marks no stages moves nothing");
    assert.equal(statusFromCard("booked", { recorded: "renamed-stream" }, done("renamed-stream")), "recorded", "the snapshot names the stage Task");
  });

  it("auto-picks midday recordingDate when omitted on create", async () => {
    const created = await invoke("POST", "/api/podcast-episodes", {
      title: "Auto slot episode",
      guests: [{ name: "Auto Guest" }],
      status: "booked",
    });
    assert.equal(created.statusCode, 201, created.body);
    const episode = data(created);
    assert.ok(episode.recordingDate, "expected auto recordingDate");
    assert.equal(episode.recordingDateAutoSelected, true);
    assert.equal(episode.recordingSlot.window, "midday");
    assert.equal(episode.recordingSlot.localTime, "12:30");
    assert.notEqual(episode.recordingSlot.localTime, "16:30");
  });

  it("honors explicit recordingDate override", async () => {
    const created = await invoke("POST", "/api/podcast-episodes", {
      title: "Override slot episode",
      guests: [{ name: "Override Guest" }],
      status: "booked",
      recordingDate: "2027-06-15",
    });
    assert.equal(created.statusCode, 201, created.body);
    const episode = data(created);
    assert.equal(episode.recordingDate, "2027-06-15");
    assert.equal(episode.recordingDateAutoSelected, undefined);
    assert.equal(episode.recordingSlot, undefined);
  });

  it("lists next-recording-slot separately from release next-slot", async () => {
    const recording = await invoke("GET", "/api/podcast-episodes/next-recording-slot", undefined, { count: "2" });
    assert.equal(recording.statusCode, 200, recording.body);
    const body = data(recording);
    assert.ok(Array.isArray(body.slots));
    assert.equal(body.preference.primary, "midday");
    assert.equal(body.preference.eveningLocalTime, "17:00");
    assert.match(body.preference.note, /not workshop/);
  });

  it("uses Google blockers when listing podcast recording slots", async () => {
    const monday = addDays(berlinToday(), 7);
    let targetMonday = monday;
    while (isoWeekday(targetMonday) !== 1) targetMonday = addDays(targetMonday, 1);
    const baseline = await loadRecordingOccupancy(client);
    const existingDates = takenRecordingDates(baseline.episodes, baseline.eventCardDates);
    for (const hold of baseline.holds) {
      if (hold.status === "tentative" || hold.status === "confirmed") existingDates.add(hold.date);
    }
    while ([targetMonday, addDays(targetMonday, 7), addDays(targetMonday, 8)].some((date) => existingDates.has(date))) {
      targetMonday = addDays(targetMonday, 7);
    }
    const followingMonday = addDays(targetMonday, 7);
    const followingTuesday = addDays(targetMonday, 8);
    const berlinOffset = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Berlin",
      timeZoneName: "longOffset",
    }).formatToParts(new Date(`${targetMonday}T12:00:00Z`)).find((part) => part.type === "timeZoneName")!.value.replace("GMT", "");

    await saveCalendarOverlaySettings(client, { connectionId: "synthetic-calendar" }, "calendar-test");
    const googleCalls: string[] = [];
    setOwnerCalendarProviderClientsForTests({
      readSecret: async () => "synthetic-machine-token",
      fetch: async (input) => {
        const url = String(input);
        googleCalls.push(url);
        if (url.endsWith("/api/agent/token")) return Response.json({ access_token: "synthetic-google-token" });
        if (url.includes("googleapis.com/calendar/v3/calendars/")) {
          return Response.json({ items: [
            {
              id: "vibekon-block",
              summary: "VibeKon",
              status: "confirmed",
              start: { dateTime: `${targetMonday}T10:00:00${berlinOffset}` },
              end: { dateTime: `${targetMonday}T16:00:00${berlinOffset}` },
            },
            {
              id: "malta-all-day",
              summary: "Malta trip",
              status: "confirmed",
              start: { date: followingMonday },
              end: { date: followingTuesday },
            },
            {
              id: "malta-tuesday",
              summary: "Malta trip",
              status: "confirmed",
              start: { dateTime: `${followingTuesday}T09:30:00${berlinOffset}` },
              end: { dateTime: `${followingTuesday}T18:00:00${berlinOffset}` },
            },
          ] });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    try {
      const occupancy = await loadRecordingOccupancy(client);
      assert.ok(occupancy.ownerFreeWindows, `Google occupancy should be applied: ${JSON.stringify(occupancy)}`);
      assert.ok(googleCalls.some((url) => url.includes("googleapis.com")), `Google API should be queried: ${googleCalls.join(",")}`);
      const response = await invoke("GET", "/api/podcast-episodes/next-recording-slot", undefined, { count: "52" });
      assert.equal(response.statusCode, 200, response.body);
      const slots = data(response).slots;
      assert.deepEqual(
        slots.filter((slot: any) => slot.date === targetMonday).map((slot: any) => slot.window),
        ["evening"],
        "the Google 10:00–16:00 VibeKon event blocks 12:30 while leaving 17:00 free",
      );
      assert.ok(!slots.some((slot: any) => slot.date === followingMonday), "the Google all-day trip blocks Monday");
      assert.ok(!slots.some((slot: any) => slot.date === followingTuesday), "the Google 09:30–18:00 trip blocks Tuesday");
    } finally {
      try {
        await saveCalendarOverlaySettings(client, { connectionId: "" }, "calendar-test");
      } finally {
        setOwnerCalendarProviderClientsForTests({ readSecret: async () => "", fetch: globalThis.fetch });
      }
    }
  });

  it("uses registered and public profile IDs, then generates missing guest IDs", async () => {
    await createPerson(client, { name: "Synthetic Registered", slug: "registeredidentity" });
    setPublicGuestProfileFetchForTests(async (url) => {
      if (String(url) === "https://datatalks.club/sitemaps/people.xml") {
        return new Response("<urlset><url><loc>https://datatalks.club/people/synthetic-newguest.html</loc></url></urlset>");
      }
      assert.equal(String(url), "https://datatalks.club/wiki/graph/graph.json");
      return Response.json({ nodes: [
        { type: "person", title: "Synthetic Registered", url: "/people/syntheticregistered.html" },
        { type: "person", title: "Synthetic Double-Barrel", url: "/people/syntheticdouble-barrel.html" },
      ] });
    });
    try {
      const created = await invoke("POST", "/api/podcast-episodes", {
        ...booked,
        guests: [
          { name: "  synthetic   REGISTERED ", slug: "synthetic-registered", email: "guest@example.test" },
          { name: "Synthetic Double-Barrel", slug: "synthetic-double-barrel" },
          { name: "Jäne St. Doe" },
          { name: "Synthetic Newguest" },
        ],
      });
      assert.equal(created.statusCode, 201, created.body);
      const episode = data(created);
      assert.deepEqual(episode.guests, [
        { name: "  synthetic   REGISTERED ", slug: "registeredidentity", email: "guest@example.test" },
        { name: "Synthetic Double-Barrel", slug: "syntheticdouble-barrel" },
        { name: "Jäne St. Doe", slug: "janestdoe" },
        { name: "Synthetic Newguest", slug: "synthetic-newguest" },
      ]);

      const path = `/api/podcast-episodes/${episode.id}`;
      const change = { version: episode.version, guests: [
        { name: "Synthetic Double-Barrel" },
        { name: "Jane Doe", slug: "jane-doe" },
      ] };
      const expected = [
        { name: "Synthetic Double-Barrel", slug: "syntheticdouble-barrel" },
        { name: "Jane Doe", slug: "janedoe" },
      ];
      const preview = await invoke("PUT", path, { ...change, dryRun: true });
      assert.equal(preview.statusCode, 200, preview.body);
      assert.deepEqual(data(preview).guests, expected);
      assert.deepEqual((await getPodcastEpisode(client, episode.id))?.guests, episode.guests);
      const updated = await invoke("PUT", path, change);
      assert.equal(updated.statusCode, 200, updated.body);
      assert.deepEqual((await getPodcastEpisode(client, episode.id))?.guests, expected);
    } finally {
      setPublicGuestProfileFetchForTests();
    }
  });

  it("can edit a cancelled episode after its episode number is reused", async () => {
    const slot = {
      ...booked, season: 98, episode: 1, releaseDate: "2028-01-07", releaseAssignmentStatus: "provisional",
    };
    const cancelled = await invoke("POST", "/api/podcast-episodes", { ...slot, status: "cancelled" });
    assert.equal(cancelled.statusCode, 201, cancelled.body);
    const active = await invoke("POST", "/api/podcast-episodes", slot);
    assert.equal(active.statusCode, 201, active.body);

    const { id, version } = data(cancelled);
    const updated = await invoke("PUT", `/api/podcast-episodes/${id}`, { version, guests: [{ name: "Cancelled Guest" }] });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(data(updated).status, "cancelled");
    assert.deepEqual(data(updated).guests, [{ name: "Cancelled Guest", slug: "cancelledguest" }]);
  });

});

function setOwnerCalendarProviderClientsForTests(value: Parameters<typeof setOwnerCalendarClients>[0]) { setOwnerCalendarClients({ ...value, ...(value.fetch ? { fetch: withOwnerAvailability(value.fetch) } : {}) }); }

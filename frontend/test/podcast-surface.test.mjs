import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  episodeCode, episodeKeyDate, episodeSummary, episodeTitle, filterEpisodes, groupEpisodes,
  parseGuestNames, seasonsOf, suggestNextNumber,
} from "../src/surfaces/podcast/model.js";
import { formChanges } from "../src/surfaces/podcast/detail.js";
import { createBody } from "../src/surfaces/podcast/create-dialog.js";
import { createPodcastSurface } from "../src/surfaces/podcast/index.js";
import { FakeDocument, FakeElement, findAllByClass, findByText, nextTicks } from "./support/fake-dom.mjs";

const originalDocument = globalThis.document;

afterEach(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
});

function episode(id, fields = {}) {
  return {
    id,
    season: 25,
    episode: 1,
    title: `Synthetic ${id}`,
    guests: [{ name: `Guest ${id}` }],
    status: "booked",
    recordingDate: "2026-11-04",
    links: {},
    cardId: null,
    card: null,
    version: 1,
    ...fields,
  };
}

const REGISTER = [
  episode("booked-late", { episode: 5, recordingDate: "2026-12-01" }),
  episode("booked-soon", { episode: 4, recordingDate: "2026-11-02" }),
  episode("scheduled", { episode: 3, status: "scheduled", releaseDate: "2026-11-20", recordingDate: "2026-10-01" }),
  episode("pub-25", { episode: 2, status: "published", releaseDate: "2026-09-01" }),
  episode("pub-24", { season: 24, episode: 9, status: "published", releaseDate: "2026-03-01" }),
  episode("cancelled", { season: 24, episode: 8, status: "cancelled" }),
  episode("loose", { season: null, episode: null, status: "published", releaseDate: "2020-01-01" }),
];

describe("podcast model", () => {
  test("codes, titles and summaries read from the record", () => {
    assert.equal(episodeCode({ season: 25, episode: 3 }), "S25E3");
    assert.equal(episodeCode({ season: 25 }), "S25");
    assert.equal(episodeCode({}), "");
    assert.equal(episodeSummary({ title: "Shipping ML", guests: [{ name: "Ada" }, { name: "Bo" }] }), "Ada, Bo: Shipping ML");
    assert.equal(episodeSummary({ guests: [] }), "Untitled episode");
    assert.equal(episodeTitle({ guests: [{ name: "Ada" }] }), "Podcast with Ada");
  });

  test("the key date is the recording while booked and the release after", () => {
    assert.deepEqual(episodeKeyDate({ status: "booked", recordingDate: "2026-11-04", releaseDate: "2026-12-01" }), { kind: "recording", value: "2026-11-04" });
    assert.deepEqual(episodeKeyDate({ status: "edited", recordingDate: "2026-11-04" }), { kind: "recording", value: "2026-11-04" });
    assert.deepEqual(episodeKeyDate({ status: "published", releaseDate: "2026-12-01" }), { kind: "release", value: "2026-12-01" });
  });

  test("groups upcoming first by date, then seasons newest first, then unnumbered", () => {
    const groups = groupEpisodes(REGISTER);
    assert.deepEqual(groups.map((group) => group.label), ["Upcoming", "Season 25", "Season 24", "No season"]);
    assert.deepEqual(groups[0].episodes.map((item) => item.id), ["booked-soon", "scheduled", "booked-late"]);
    assert.deepEqual(groups[2].episodes.map((item) => item.id), ["pub-24", "cancelled"]);
  });

  test("filters by status, season and guest or title", () => {
    assert.deepEqual(filterEpisodes(REGISTER, { status: "upcoming" }).map((item) => item.id), ["booked-late", "booked-soon", "scheduled"]);
    assert.deepEqual(filterEpisodes(REGISTER, { status: "published", season: "24" }).map((item) => item.id), ["pub-24"]);
    assert.deepEqual(filterEpisodes(REGISTER, { status: "all", query: "guest pub-25" }).map((item) => item.id), ["pub-25"]);
    assert.deepEqual(filterEpisodes(REGISTER, { status: "all", query: "s24e9" }).map((item) => item.id), ["pub-24"]);
    assert.deepEqual(seasonsOf(REGISTER), [25, 24]);
    assert.deepEqual(filterEpisodes(REGISTER, { status: "recorded" }).map((item) => item.id), []);
  });

  test("suggests the next free number and keeps guest slugs by name", () => {
    assert.deepEqual(suggestNextNumber(REGISTER), { season: 25, episode: 6 });
    assert.deepEqual(suggestNextNumber([]), { season: null, episode: null });
    assert.deepEqual(parseGuestNames("Ada Example, Bo", [{ name: "ada example", slug: "ada" }]), [{ name: "Ada Example", slug: "ada" }, { name: "Bo" }]);
  });

  test("form changes carry only what moved, clearing with null", () => {
    const record = episode("e", { links: { youtube: "https://y.example/1" }, notes: "Old" });
    assert.deepEqual(
      formChanges(record, {
        title: record.title, guests: "Guest e", season: "25", episode: "2", recordingDate: "2026-11-04",
        releaseDate: "2026-12-25", releaseAssignmentStatus: "provisional", websiteSlug: "", notes: "", "link-youtube": "", "link-spotify": "https://s.example/1",
      }),
      { episode: 2, releaseDate: "2026-12-25", releaseAssignmentStatus: "provisional", notes: null, links: { spotify: "https://s.example/1" } },
    );
    assert.deepEqual(createBody({ guests: "Ada", title: "", season: "26", episode: "1", releaseDate: "2026-11-20", releaseAssignmentStatus: "provisional", status: "" }), {
      status: "booked", guests: [{ name: "Ada" }], season: 26, episode: 1, releaseDate: "2026-11-20", releaseAssignmentStatus: "provisional",
    });
    assert.deepEqual(
      formChanges(episode("p", { season: 26, episode: 1, releaseDate: "2026-11-20", releaseAssignmentStatus: "provisional" }), {
        title: "Synthetic p", guests: "Guest p", season: "26", episode: "1", recordingDate: "2026-11-04",
        releaseDate: "2026-11-20", releaseAssignmentStatus: "final", websiteSlug: "", notes: "",
        "link-youtube": "", "link-spotify": "",
      }),
      { releaseAssignmentStatus: "final" },
    );
  });
});

function harness({ episodes = REGISTER, routeId = "", view = "", handlers = {}, today = "2026-10-15" } = {}) {
  const documentList = new FakeElement("main");
  const body = new FakeElement("body");
  const document = new FakeDocument(documentList, body);
  document.body = body;
  globalThis.document = document;
  let route = { params: new URLSearchParams({ ...(view ? { view } : {}), ...(routeId ? { episodeId: routeId } : {}) }) };
  const calls = [];
  let records = episodes.map((item) => ({ ...item }));
  const surface = createPodcastSurface({
    apiUrl: (path) => new URL(path, "https://dataops.test"),
    documentList,
    documentRef: document,
    getActiveWorkspaceRoute: () => route,
    getActiveWorkspaceView: () => "podcast",
    navigateCanonicalWorkspace: (path, params = {}, options = {}) => {
      calls.push(["navigate", path, params, options]);
      const match = /^\/podcast\/(.+)$/.exec(path);
      route = { params: new URLSearchParams({ ...params, ...(match ? { episodeId: decodeURIComponent(match[1]) } : {}) }) };
      if (path.startsWith("/podcast") && options.render !== false) surface.renderPodcastSurface();
    },
    request: async (url, options = {}) => {
      const method = options.method || "GET";
      const path = new URL(url).pathname;
      const payload = options.body ? JSON.parse(options.body) : undefined;
      calls.push([method, path, payload]);
      const handler = handlers[`${method} ${path}`];
      if (handler) return handler(payload, records);
      if (method === "GET" && path === "/api/podcast-episodes") return { items: records };
      const id = decodeURIComponent(path.split("/")[3] || "");
      if (method === "GET") {
        const found = records.find((item) => item.id === id);
        if (!found) throw Object.assign(new Error("Not found"), { status: 404 });
        return found;
      }
      if (method === "PUT") {
        const current = records.find((item) => item.id === id);
        if (payload.version !== current.version) throw Object.assign(new Error("Episode changed; reload and retry"), { status: 409 });
        const { version, ...changes } = payload;
        const next = { ...current, ...changes, version: version + 1 };
        delete next.card;
        records = records.map((item) => (item.id === id ? { ...next, card: current.card } : item));
        return next;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    setRouteTitle: (title) => calls.push(["title", title]),
    getDialogs: () => undefined,
    today: () => today,
  });
  return {
    surface, documentList, document, calls,
    setRecords: (next) => { records = next; },
    get records() { return records; },
  };
}

/** The text of every element that holds text of its own, to count what the page says. */
function leaves(root) {
  return [root, ...root.querySelectorAll("*")]
    .filter((node) => node.children.every((child) => child.tagName === "#text"))
    .map((node) => node.textContent.trim())
    .filter(Boolean);
}

function rows(root) {
  return findAllByClass(root, "dk-split__item").map((row) => row.dataset.episodeId);
}

describe("Podcast surface", () => {
  test("loads, lists upcoming episodes grouped, and filters from one row of stage, season and search", async () => {
    const { surface, documentList, calls } = harness();
    surface.renderPodcastSurface();
    assert.ok(findByText(documentList, "Loading episodes…"));
    await nextTicks(4);
    assert.ok(findByText(documentList, "Podcast", "h1"));
    assert.ok(calls.some(([kind, title]) => kind === "title" && title === "Podcast"));
    const header = documentList.querySelector(".dk-page-header");
    assert.ok(header.querySelector(".dk-page-header__actions [data-dk-create]"), "New episode sits in the page header with the c shortcut");
    assert.equal(documentList.querySelectorAll("[data-dk-create]").length, 1);
    assert.equal(documentList.querySelector(".podcast-list .dk-split__head"), null, "the list has no pane header");
    assert.equal(documentList.querySelector(".podcast-status-filter[role=\"radiogroup\"]"), null, "one tab row only");
    assert.equal(documentList.querySelector(".dk-split").dataset.view, "list");
    assert.equal(documentList.querySelector('[data-podcast-view="pipeline"]').getAttribute("aria-current"), "page");
    assert.equal(documentList.querySelector('[data-podcast-view="seasons"]').href, "/podcast?view=seasons");
    assert.deepEqual(rows(documentList), ["booked-soon", "scheduled", "booked-late"]);
    assert.ok(findByText(documentList, "Upcoming", "h3"));
    assert.equal(documentList.querySelector(".dk-stat-strip"), null);
    assert.equal(documentList.querySelector(".dk-split__detail"), null, "no detail pane: an episode is its own page");

    const tools = documentList.querySelector(".podcast-tools");
    const stage = tools.querySelector("select.podcast-status-filter");
    assert.equal(stage.value, "upcoming");
    assert.deepEqual(stage.querySelectorAll("option").map((option) => option.textContent),
      ["All stages", "Booked", "Recorded", "Edited", "Scheduled"]);
    assert.ok(tools.querySelector(".podcast-season-filter") && tools.querySelector(".podcast-search"), "stage, season and search share one row");
    stage.value = "booked";
    await stage.dispatch("change");
    assert.deepEqual(rows(documentList), ["booked-soon", "booked-late"]);
    assert.equal(documentList.querySelector(".podcast-season"), null, "Pipeline does not contain the season register");

    const season = documentList.querySelector(".podcast-season-filter");
    season.value = "25";
    await season.dispatch("change");
    assert.deepEqual(rows(documentList), ["booked-soon", "booked-late"]);

    const search = documentList.querySelector(".podcast-search");
    search.value = "nobody";
    await search.dispatch("input");
    assert.ok(findByText(documentList, "No matches"));
    assert.equal(documentList.querySelector(".podcast-search").value, "nobody");
  });

  test("Pipeline and Seasons / Episodes are separate panes", async () => {
    const { surface, documentList } = harness();
    surface.renderPodcastSurface();
    await nextTicks(4);
    assert.deepEqual(rows(documentList), ["booked-soon", "scheduled", "booked-late"]);
    assert.equal(documentList.querySelector(".podcast-season"), null);
    assert.equal(documentList.querySelector('[data-podcast-view="pipeline"]').getAttribute("aria-current"), "page");
    await documentList.querySelector('[data-podcast-view="seasons"]').dispatch("click", { button: 0 });
    assert.deepEqual(documentList.querySelectorAll(".podcast-season").map((season) => season.dataset.season), ["25", "24"]);
    assert.equal(documentList.querySelector(".podcast-pipeline"), null);
    assert.equal(documentList.querySelector(".podcast-status-filter"), null);
    assert.equal(documentList.querySelector('[data-podcast-view="seasons"]').getAttribute("aria-current"), "page");
  });

  test("rows read code, guest and title, status and date, and open the episode's page", async () => {
    const { surface, documentList, calls } = harness();
    surface.renderPodcastSurface();
    await nextTicks(4);
    const row = documentList.querySelector('[data-episode-id="booked-soon"]');
    assert.equal(row.href, "/podcast/booked-soon");
    assert.ok(findByText(row, "S25E4", ".podcast-row__code"));
    assert.ok(findByText(row, "Guest booked-soon: Synthetic booked-soon"));
    assert.ok(findByText(row, "Booked", ".podcast-status"));
    assert.equal(row.querySelector("[data-assignment]").textContent, "Unassigned");
    assert.ok(findByText(row, "2 Nov 2026"));
    await row.dispatch("click", { button: 0 });
    assert.deepEqual(calls.find(([kind]) => kind === "navigate"), ["navigate", "/podcast/booked-soon", {}, {}]);
    // The episode owns the canvas: no Podcast heading, tabs or list around it.
    const record = documentList.querySelector(".podcast-episode");
    assert.ok(findByText(record, "Synthetic booked-soon", "h1"));
    assert.equal(documentList.querySelector(".podcast-header"), null);
    assert.equal(documentList.querySelector(".podcast-views"), null);
    assert.equal(documentList.querySelector(".podcast-list"), null);
    const back = record.querySelector(".dk-record__back");
    assert.equal(back.getAttribute("href"), "/podcast");
    assert.ok(findByText(back, "Podcast"), "the way back names where it goes");
  });

  test("an episode opened by its address reads that episode alone, on a record-shaped loading state", async () => {
    const { surface, documentList, calls } = harness({ routeId: "scheduled" });
    surface.renderPodcastSurface();
    const loading = documentList.querySelector(".podcast-episode-loading");
    assert.ok(loading, "the record's place is held while it loads");
    assert.equal(loading.querySelector(".dk-record__back").getAttribute("href"), "/podcast");
    assert.match(loading.children[1].innerHTML, /record-skeleton" role="status" aria-label="Loading episode"/);
    await nextTicks(4);
    assert.ok(findByText(documentList.querySelector(".podcast-episode"), "Synthetic scheduled", "h1"));
    const reads = calls.filter(([method]) => method === "GET").map(([, path]) => path);
    assert.deepEqual(reads, ["/api/podcast-episodes/scheduled"], "the register is not read for one episode");
    // The route's own hydration reads nothing new and paints nothing again.
    const painted = documentList.querySelector(".podcast-episode");
    await surface.refreshPodcastEpisodes({ rerender: true });
    assert.equal(documentList.querySelector(".podcast-episode"), painted);
  });

  test("the episode page says its state once, then the next step with the one filled button", async () => {
    const linked = episode("linked", {
      status: "recorded",
      releaseDate: "2026-11-20",
      cardId: "card-1",
      card: { id: "card-1", title: "Podcast with Guest linked", stage: "preparation", taskCount: 9, openTaskCount: 7, podcastDocUrl: "/podcast-docs/doc-1" },
      links: { youtube: "https://youtube.example/watch?v=1", website: "https://site.example/ep" },
      notes: "Bring the slides.",
      websiteSlug: "synthetic-linked",
      version: 3,
    });
    const { surface, documentList, calls } = harness({ episodes: [linked], routeId: "linked" });
    surface.renderPodcastSurface();
    await nextTicks(4);
    const record = documentList.querySelector(".podcast-episode");
    const state = record.querySelector(".dk-record__state");
    assert.deepEqual(state.querySelectorAll(".dk-badge").map((badge) => badge.textContent), ["Recorded"], "one state badge");
    assert.deepEqual(
      state.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent),
      ["S25E1", "Release 20 Nov 2026", "with Guest linked"],
    );
    assert.ok(state.querySelector(".dk-record__fact").classList.contains("dk-record__fact--data"), "the code reads as data");
    assert.equal(record.querySelector(".dk-record__context").textContent, "Episode · Season 25");
    // Each fact once: the code, the status word, the release date and the guest stay in the head.
    for (const once of ["S25E1", "Recorded", "Release 20 Nov 2026", "20 Nov 2026", "Guest linked", "with Guest linked"]) {
      assert.equal(leaves(record).filter((text) => text === once).length <= 1, true, `${once} is said once`);
    }
    assert.equal(leaves(record).filter((text) => text.includes("20 Nov 2026")).length, 1);
    assert.equal(leaves(record).filter((text) => text.includes("S25E1")).length, 1);
    assert.equal(findByText(record, "Intended release", "dt"), undefined, "the head already gives the release date");

    const next = record.querySelector(".dk-next");
    assert.ok(findByText(next, "Edit the recording", ".dk-next__text"));
    assert.ok(findByText(next, "Card in Preparation, 7 of 9 Tasks open. The status follows its Tasks.", ".dk-next__meta"));
    const open = next.querySelector('[data-podcast-action="open-card"]');
    assert.equal(open.textContent, "Open card");
    // A link to the Card's own address: the app opens it over the episode.
    assert.equal(open.getAttribute("href"), "/cards?cardId=card-1");
    assert.deepEqual(record.querySelectorAll(".dk-button--primary"), [open], "one filled button, the next step's");

    const actions = record.querySelector(".dk-record__actions");
    assert.deepEqual(actions.children.map((child) => child.textContent), ["Edit", "Mark bookedMark editedMark scheduledMark publishedCancel episode…"]);
    assert.equal(record.querySelector("select"), null, "the status is not also a select");
    const menu = actions.querySelectorAll(".dk-menu__item");
    assert.ok(menu.at(-1).classList.contains("dk-menu__item--danger"), "the destructive action is last, in danger text");
    assert.equal(record.querySelector(".dk-button--danger"), null);

    assert.deepEqual(record.querySelectorAll(".podcast-link").map((link) => link.dataset.link), ["youtube", "website"]);
    assert.deepEqual(record.querySelectorAll(".dk-record__section-title").map((title) => title.textContent), ["Details", "Publication", "Notes"]);
    assert.ok(findByText(record, "Bring the slides.", ".podcast-notes"));
    const details = record.querySelector(".dk-record__aside");
    assert.deepEqual(details.querySelectorAll("dt").map((term) => term.textContent), ["Recording", "Website slug", "Guest"]);
    const guestDocument = details.querySelector("[data-podcast-guest-doc-link]");
    assert.match(guestDocument.textContent, /^Guest document/, "a link by its name, never its route");
    assert.equal(guestDocument.href, "/podcast-docs/doc-1");
    assert.equal(leaves(record).some((text) => /podcast-docs|https?:\/\//.test(text)), false, "no raw address on the page");

    await record.querySelector('[data-podcast-status="edited"]').click();
    await nextTicks(2);
    assert.deepEqual(calls.find(([method]) => method === "PUT"), ["PUT", "/api/podcast-episodes/linked", { status: "edited", version: 3 }]);
    assert.ok(findByText(documentList, "Marked edited."));
    assert.equal(documentList.querySelector("[data-episode-status]").textContent, "Edited");
    assert.ok(documentList.querySelector('[data-podcast-action="open-card"]'), "the Card survives a save");
  });

  test("Cancel episode asks first and confirms with the danger button", async () => {
    const { surface, documentList, document, calls } = harness({ episodes: [episode("doomed", { version: 6 })], routeId: "doomed" });
    surface.renderPodcastSurface();
    await nextTicks(4);
    await documentList.querySelector('[data-podcast-status="cancelled"]').click();
    assert.equal(calls.some(([method]) => method === "PUT"), false, "nothing is written before the confirmation");
    const dialog = document.body.querySelector(".podcast-cancel-dialog");
    dialog.close = () => dialog.dispatch("close");
    assert.ok(findByText(dialog, "Cancel this episode?", "h2"));
    assert.match(dialog.textContent, /“Synthetic doomed” leaves the Pipeline/);
    const confirm = dialog.querySelector('[data-podcast-action="confirm-cancel"]');
    assert.ok(confirm.classList.contains("dk-button--danger"));
    assert.equal(dialog.querySelector(".dk-button--primary"), null);
    await confirm.click();
    await nextTicks(2);
    assert.deepEqual(calls.find(([method]) => method === "PUT"), ["PUT", "/api/podcast-episodes/doomed", { status: "cancelled", version: 6 }]);
    const record = documentList.querySelector(".podcast-episode");
    assert.equal(record.querySelector("[data-episode-status]").textContent, "Cancelled");
    assert.ok(record.querySelector(".dk-next").classList.contains("dk-next--idle"));
    assert.ok(findByText(record, "Cancelled. Nothing is due.", ".dk-next__text"));
    assert.equal(record.querySelector('[data-podcast-status="cancelled"]'), null, "a cancelled episode is not cancelled again");
    assert.ok(record.querySelector('[data-podcast-status="booked"]'), "another status brings it back");
  });

  test("the release slot is explicit and can be finalized after recording", async () => {
    const planned = episode("planned", {
      season: 26,
      episode: 1,
      releaseDate: "2026-11-20",
      releaseAssignmentStatus: "provisional",
      status: "recorded",
      release: { fullyScheduled: false, warnings: [{ code: "slot-not-final", message: "Recorded, but the release slot is still provisional: confirm the final slot" }] },
      version: 4,
    });
    const { surface, documentList, calls } = harness({
      episodes: [planned],
      routeId: "planned",
      handlers: {
        "PUT /api/podcast-episodes/planned": (payload, records) => ({
          ...records[0], releaseAssignmentStatus: "final", version: 5, release: { fullyScheduled: false, warnings: [] },
        }),
      },
    });
    surface.renderPodcastSurface();
    await nextTicks(4);
    const slot = documentList.querySelector(".podcast-release-slot");
    assert.equal(slot.dataset.assignment, "provisional");
    assert.equal(slot.textContent, "Provisional");
    const warning = documentList.querySelector(".podcast-release-warning");
    assert.equal(warning.dataset.code, "slot-not-final");
    assert.equal(documentList.querySelector(".podcast-release-scheduled"), null, "the warning already says what the release lacks");
    const finalize = documentList.querySelector('[data-podcast-action="finalize-release-assignment"]');
    assert.equal(finalize.textContent, "Finalize release slot");
    assert.equal(finalize.classList.contains("dk-button--primary"), false);
    await finalize.click();
    await nextTicks(2);
    assert.deepEqual(calls.find(([method]) => method === "PUT"), [
      "PUT", "/api/podcast-episodes/planned", { releaseAssignmentStatus: "final", version: 4 },
    ]);
    assert.equal(documentList.querySelector(".podcast-release-slot").textContent, "Final");
    assert.equal(documentList.querySelector('[data-podcast-action="finalize-release-assignment"]'), null);
    assert.equal(documentList.querySelector(".podcast-release-scheduled").dataset.fullyScheduled, "false");
  });

  test("an episode without a Card offers to create it and is still set by hand, with no evidence gate", async () => {
    const bare = episode("bare", { status: "edited", version: 2, releaseDate: "2026-12-01" });
    const first = harness({ episodes: [bare], routeId: "bare" });
    first.surface.renderPodcastSurface();
    await nextTicks(4);
    const next = first.documentList.querySelector(".dk-next");
    assert.ok(findByText(next, "Create the Card that runs this episode", ".dk-next__text"));
    assert.equal(next.querySelector(".dk-next__meta").textContent, "From the podcast template, anchored on the recording date.");
    await first.documentList.querySelector('[data-podcast-status="published"]').click();
    await nextTicks(2);
    assert.deepEqual(first.calls.find(([method]) => method === "PUT"), ["PUT", "/api/podcast-episodes/bare", { status: "published", version: 2 }]);
  });

  test("a stuck episode carries the exception as a second badge and says why beside the step", async () => {
    const stuck = episode("stuck", { status: "recorded", recordingDate: "2026-06-01", season: null, episode: null });
    const { surface, documentList } = harness({ episodes: [stuck], routeId: "stuck" });
    surface.renderPodcastSurface();
    await nextTicks(4);
    const record = documentList.querySelector(".podcast-episode");
    assert.deepEqual(record.querySelector(".dk-record__state").querySelectorAll(".dk-badge").map((badge) => badge.textContent), ["Recorded", "Stuck"]);
    assert.equal(record.querySelector(".dk-record__context").textContent, "Episode");
    assert.match(record.querySelector(".dk-next__meta").textContent, /^Recorded 4 months ago, still not edited\. /);
  });

  test("a version conflict keeps the form, names the conflict and reloads on request", async () => {
    const { surface, documentList, calls, setRecords, records } = harness({ routeId: "booked-soon" });
    surface.renderPodcastSurface();
    await nextTicks(4);
    await documentList.querySelector('[data-podcast-action="edit"]').click();
    const form = documentList.querySelector(".podcast-edit-form");
    assert.ok(form);
    const editing = documentList.querySelector(".podcast-episode");
    assert.ok(editing.querySelector(".dk-record__back"), "the way back stays while editing");
    assert.equal(editing.querySelector(".dk-next"), null);
    assert.equal(editing.querySelector(".dk-record__actions"), null);
    assert.deepEqual(editing.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Save episode"]);
    setRecords(records.map((item) => (item.id === "booked-soon" ? { ...item, title: "Changed elsewhere", version: 2 } : item)));
    form.querySelector('[name="notes"]').value = "My note";
    await form.dispatch("submit");
    await nextTicks(2);
    const message = documentList.querySelector(".podcast-message");
    assert.equal(message.dataset.kind, "conflict");
    assert.match(message.textContent, /changed since you opened it/);
    assert.equal(documentList.querySelector('.podcast-edit-form [name="notes"]').value, "My note");
    await findByText(message, "Reload episode", "button").click();
    await nextTicks(2);
    assert.ok(calls.some(([method, path]) => method === "GET" && path === "/api/podcast-episodes/booked-soon"));
    assert.equal(documentList.querySelector(".podcast-edit-form"), null);
    assert.ok(findByText(documentList, "Changed elsewhere", "h1"));

    await documentList.querySelector('[data-podcast-action="edit"]').click();
    const again = documentList.querySelector(".podcast-edit-form");
    again.querySelector('[name="notes"]').value = "Second note";
    await again.dispatch("submit");
    await nextTicks(2);
    assert.deepEqual(calls.filter(([method]) => method === "PUT").at(-1)[2], { notes: "Second note", version: 2 });
    assert.ok(findByText(documentList, "Episode saved."));
  });

  test("a published episode shows its links by name, names only the missing ones, and has nothing due", async () => {
    const out = episode("out", {
      status: "published",
      releaseDate: "2026-10-02",
      recordingDate: null,
      links: {
        youtube: "https://youtube.example/watch?v=out",
        spotify: "https://open.spotify.com/episode/out",
        apple: "https://podcasts.apple.example/out",
        website: "https://site.example/out",
      },
      publication: { transcript: { reviewedAt: "2026-08-30T10:00:00.000Z", proofUrl: "https://review.example/out" } },
      readiness: { spotify: "not-recorded", transcript: "reviewed", website: "not-recorded", scheduledLocalDate: null },
    });
    const { surface, documentList } = harness({ episodes: [out], routeId: "out" });
    surface.renderPodcastSurface();
    await nextTicks(4);
    const record = documentList.querySelector(".podcast-episode");
    assert.equal(record.querySelector("[data-episode-date]").textContent, "Released 2 Oct 2026");
    const publication = record.querySelector(".podcast-publication");
    assert.deepEqual(publication.querySelectorAll(".podcast-link").map((link) => link.dataset.link), ["youtube", "spotify", "apple", "website"]);
    assert.ok(findByText(publication, "Missing: Anchor"));
    assert.deepEqual(publication.querySelectorAll("dt").map((term) => term.textContent), ["Evidence"]);
    assert.equal(publication.querySelector(".podcast-proof").textContent, "Transcript review");
    for (const gone of ["Intended release", "Release slot", "Spotify schedule", "Not recorded", "Website release needs evidence"]) {
      assert.equal(findByText(publication, gone), undefined, `${gone} is not shown on a published episode`);
    }
    const next = record.querySelector(".dk-next");
    assert.ok(next.classList.contains("dk-next--idle"));
    assert.ok(findByText(next, "Published. Nothing is due.", ".dk-next__text"));
    assert.ok(!record.querySelector(".dk-button--primary"), "nothing due, nothing filled");
    assert.equal(record.querySelector('[data-podcast-action="create-card"]'), null);
    assert.ok(!record.querySelector(".dk-record__aside"), "no facts left over: no empty Details column");
  });

  test("a booked episode shows its release plan; the evidence rows arrive with the recording", async () => {
    const booked = harness({ episodes: [episode("soon", { releaseDate: "2026-12-01", releaseAssignmentStatus: "provisional" })], routeId: "soon" });
    booked.surface.renderPodcastSurface();
    await nextTicks(4);
    const plan = booked.documentList.querySelector(".podcast-publication");
    assert.equal(booked.documentList.querySelector("[data-episode-date]").textContent, "Recording 4 Nov 2026");
    assert.deepEqual(plan.querySelectorAll("dt").map((term) => term.textContent), ["Intended release", "Release slot"]);
    assert.equal(plan.querySelector(".podcast-readiness"), null);
    assert.equal(plan.querySelector(".podcast-links-missing"), null);
    assert.ok(findByText(plan, "No links yet. Add them with Edit once the episode is out."));
    assert.ok(booked.documentList.querySelector('[data-podcast-action="create-card"]'));

    const recorded = harness({ episodes: [episode("taped", { status: "recorded", releaseDate: "2026-12-01", releaseAssignmentStatus: "final" })], routeId: "taped" });
    recorded.surface.renderPodcastSurface();
    await nextTicks(4);
    const evidence = recorded.documentList.querySelector(".podcast-publication");
    assert.deepEqual(evidence.querySelectorAll("dt").map((term) => term.textContent), ["Release slot", "Spotify schedule", "Spotify", "Transcript", "Website"]);
    assert.deepEqual(evidence.querySelectorAll(".podcast-readiness").map((chip) => chip.dataset.track), ["spotify", "transcript", "website"]);
    assert.equal(evidence.querySelector(".podcast-release-scheduled").dataset.fullyScheduled, "false");
  });

  test("Create card posts the version and shows the linked Card; an undated episode asks for its date first", async () => {
    const { surface, documentList, calls } = harness({
      episodes: [episode("dated", { version: 5 })],
      routeId: "dated",
      handlers: {
        "POST /api/podcast-episodes/dated/card": (payload, records) => ({
          episode: { ...records[0], cardId: "card-9", version: payload.version + 1 },
          card: { id: "card-9", title: "Synthetic dated", stage: "preparation", taskCount: 4, openTaskCount: 4 },
        }),
      },
    });
    surface.renderPodcastSurface();
    await nextTicks(4);
    const create = documentList.querySelector('[data-podcast-action="create-card"]');
    assert.ok(create.classList.contains("dk-button--primary"));
    await create.click();
    await nextTicks(2);
    assert.deepEqual(calls.find(([method]) => method === "POST"), ["POST", "/api/podcast-episodes/dated/card", { version: 5 }]);
    assert.ok(findByText(documentList, "Created Card “Synthetic dated”."));
    assert.ok(findByText(documentList, "Record the episode", ".dk-next__text"));
    assert.ok(findByText(documentList, "Card in Preparation, 4 of 4 Tasks open. The status follows its Tasks.", ".dk-next__meta"));
    assert.equal(documentList.querySelector('[data-podcast-action="open-card"]').getAttribute("href"), "/cards?cardId=card-9");
    assert.equal(documentList.querySelector('[data-podcast-action="create-card"]'), null);

    const undated = harness({ episodes: [episode("undated", { recordingDate: null })], routeId: "undated" });
    undated.surface.renderPodcastSurface();
    await nextTicks(4);
    const record = undated.documentList.querySelector(".podcast-episode");
    assert.ok(findByText(record, "Set the recording date", ".dk-next__text"));
    assert.ok(findByText(record, "The Card's Tasks count from it.", ".dk-next__meta"));
    assert.equal(record.querySelector('[data-podcast-action="create-card"]'), null);
    const edits = record.querySelectorAll('[data-podcast-action="edit"]');
    assert.deepEqual(edits.map((control) => control.textContent), ["Edit episode"], "one Edit control, the step's");
    assert.ok(edits[0].classList.contains("dk-button--primary"));
    await edits[0].click();
    assert.ok(undated.documentList.querySelector(".podcast-edit-form"));
  });

  test("New episode loads the register before opening and suggests the next number", async () => {
    const { surface, documentList, document, calls } = harness({
      handlers: {
        "POST /api/podcast-episodes": (payload) => ({ id: "new-1", version: 1, links: {}, ...payload }),
      },
    });
    surface.renderPodcastSurface();
    await nextTicks(4);
    const trigger = documentList.querySelector("[data-dk-create]");
    const before = calls.filter(([method, path]) => method === "GET" && path === "/api/podcast-episodes").length;
    await trigger.click();
    await nextTicks(2);
    assert.equal(calls.filter(([method, path]) => method === "GET" && path === "/api/podcast-episodes").length, before + 1);
    const dialog = document.body.querySelector(".podcast-dialog");
    assert.ok(dialog);
    dialog.close = () => dialog.dispatch("close");
    const form = dialog.querySelector(".podcast-create-form");
    assert.equal(form.querySelector('[name="season"]').value, "25");
    assert.equal(form.querySelector('[name="episode"]').value, "6");
    await form.dispatch("submit");
    assert.ok(findByText(dialog, "Add a guest or a title."));
    form.querySelector('[name="guests"]').value = "Ada Example";
    form.querySelector('[name="status"]').value = "recorded";
    await form.dispatch("submit");
    await nextTicks(2);
    assert.deepEqual(calls.find(([method]) => method === "POST")[2], {
      status: "recorded", guests: [{ name: "Ada Example" }], releaseAssignmentStatus: "unassigned",
    });
    assert.deepEqual(calls.filter(([kind]) => kind === "navigate").at(-1), ["navigate", "/podcast/new-1", {}, {}]);
    assert.ok(findByText(documentList, "Episode created."));
    assert.equal(documentList.querySelector(".podcast-episode").dataset.episodeId, "new-1", "the new episode's page opens");
  });

  test("an empty register offers the first episode; a stale link and an outage are recoverable", async () => {
    const empty = harness({ episodes: [] });
    empty.surface.renderPodcastSurface();
    await nextTicks(4);
    assert.ok(findByText(empty.documentList, "No episodes yet"));
    const first = findByText(empty.documentList, "Create the first episode", "button");
    assert.ok(first);
    assert.equal(first.dataset.dkCreate, undefined, "only New episode carries the shortcut");

    const stale = harness({ routeId: "gone" });
    stale.surface.renderPodcastSurface();
    await nextTicks(4);
    const missing = stale.documentList.querySelector(".podcast-episode");
    assert.ok(findByText(missing, "Episode not found", "h1"));
    assert.ok(findByText(missing, "No episode lives at this address. It may have been deleted."));
    assert.equal(missing.querySelector(".dk-record__back").getAttribute("href"), "/podcast");
    assert.equal(missing.textContent.includes("gone"), false, "the id is not shown");
    await findByText(missing, "Retry", "button").click();
    await nextTicks(4);
    assert.equal(stale.calls.filter(([method, path]) => method === "GET" && path === "/api/podcast-episodes/gone").length, 2);

    let down = true;
    const broken = harness({
      routeId: "scheduled",
      handlers: {
        "GET /api/podcast-episodes/scheduled": (payload, records) => {
          if (down) throw new Error("Synthetic outage");
          return records.find((item) => item.id === "scheduled");
        },
      },
    });
    broken.surface.renderPodcastSurface();
    await nextTicks(4);
    assert.ok(findByText(broken.documentList, "Episode unavailable", "h1"));
    assert.ok(findByText(broken.documentList, "The episode could not be loaded: Synthetic outage"));
    down = false;
    await findByText(broken.documentList, "Retry", "button").click();
    await nextTicks(4);
    assert.ok(findByText(broken.documentList, "Synthetic scheduled", "h1"));

    let fail = true;
    const outage = harness({
      view: "pipeline",
      handlers: {
        "GET /api/podcast-episodes": (payload, records) => {
          if (fail) throw new Error("Synthetic outage");
          return { items: records };
        },
      },
    });
    outage.surface.renderPodcastSurface();
    await nextTicks(4);
    assert.ok(findByText(outage.documentList, "Podcast episodes are unavailable"));
    fail = false;
    await findByText(outage.documentList, "Retry", "button").click();
    await nextTicks(4);
    assert.deepEqual(rows(outage.documentList), ["booked-soon", "scheduled", "booked-late"]);
  });
});

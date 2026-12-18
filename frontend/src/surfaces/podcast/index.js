// Podcast: the Pipeline, Seasons / Episodes and Schedule lists, and the page
// of one episode. An episode is a destination with parts of its own (guest,
// recording, publication, its Card), so /podcast/<id> owns the canvas: the
// lists' heading and tabs step aside and the way back is the page's own link.
// The list an episode was opened from stays in its URL (?view=seasons).
import "../../dakit/collection.js";
import { createPageHeader } from "../operations-overview.js";
import { openCreateEpisodeDialog } from "./create-dialog.js";
import { renderEpisodeLoading, renderEpisodePage, renderEpisodeUnavailable } from "./detail.js";
import { element, emptyState, formatDate, select, statusChip } from "./dom.js";
import { renderSchedule } from "./schedule.js";
import { renderSeasonsOverview } from "./seasons.js";
import { buildSeasonGrid, episodeFlag } from "./seasons-model.js";
import {
  episodeCode, episodeKeyDate, episodeSummary, filterEpisodes, groupEpisodes,
  matchesStatusFilter, releaseAssignmentLabel, releaseAssignmentState, seasonsOf, STATUS_FILTERS,
} from "./model.js";

const enc = encodeURIComponent;

export function createPodcastSurface(context) {
  const {
    apiUrl,
    documentList,
    documentRef = globalThis.document,
    getActiveWorkspaceRoute,
    getActiveWorkspaceView,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    getDialogs = () => globalThis.dakitDialogs,
    today = () => new Date().toISOString().slice(0, 10),
  } = context;

  const state = {
    loaded: false,
    error: "",
    episodes: [],
    filter: "upcoming",
    season: "",
    query: "",
    editingId: "",
    // What the last write on an episode said, shown on that episode's page
    // until the person acts again or leaves it: { id, text }.
    notice: null,
    // Why the open episode cannot be shown: { id, missing } or { id, error }.
    unavailable: null,
  };
  let inFlight = null;
  let episodeFlight = null;

  function routeEpisodeId() {
    return getActiveWorkspaceRoute()?.params?.get("episodeId") || "";
  }

  /** Pipeline is the default; Seasons / Episodes is selected with ?view=seasons. */
  function currentView() {
    return getActiveWorkspaceRoute()?.params?.get("view") === "seasons" ? "seasons" : "pipeline";
  }

  function viewParams(view = currentView()) {
    return view === "seasons" ? { view: "seasons" } : {};
  }

  function isScheduleRoute() {
    return getActiveWorkspaceRoute()?.path === "/podcast/schedule";
  }

  function isActive() {
    return getActiveWorkspaceView() === "podcast";
  }

  /** Where the open episode's way back leads: the list it was opened from. */
  function listHref() {
    return currentView() === "seasons" ? "/podcast?view=seasons" : "/podcast";
  }

  // An episode's page reads that one episode, not the register around it.
  // One read at a time; a read that changes nothing paints nothing, and an
  // open edit form is never replaced under the person typing in it.
  async function refreshEpisode(id, options = {}) {
    if (episodeFlight?.id === id) {
      await episodeFlight.promise;
      return;
    }
    const known = state.episodes.find((episode) => episode.id === id);
    const before = JSON.stringify(known || null);
    let changed = true;
    const promise = (async () => {
      try {
        const episode = await request(apiUrl(`/api/podcast-episodes/${enc(id)}`));
        changed = JSON.stringify(episode) !== before;
        replaceEpisode(episode);
        state.unavailable = null;
      } catch (error) {
        if (error?.status === 404) {
          state.episodes = state.episodes.filter((episode) => episode.id !== id);
          state.unavailable = { id, missing: true };
        } else if (known) changed = false;
        else state.unavailable = { id, error: error?.message || "request failed" };
      }
    })();
    episodeFlight = { id, promise };
    await promise;
    episodeFlight = null;
    if (options.rerender === false || !changed || !isActive()) return;
    if (routeEpisodeId() === id && state.editingId !== id) renderPodcastSurface();
  }

  // One load at a time; whoever started it re-renders when it lands, so a
  // route's render and its hydration never paint the page twice.
  async function refreshPodcastEpisodes(options = {}) {
    const openId = isScheduleRoute() ? "" : routeEpisodeId();
    if (openId) return refreshEpisode(openId, options);
    if (inFlight) {
      await inFlight;
      return;
    }
    inFlight = (async () => {
      try {
        const payload = await request(apiUrl("/api/podcast-episodes"));
        state.episodes = Array.isArray(payload?.items) ? payload.items : [];
        state.loaded = true;
        state.error = "";
      } catch (error) {
        state.error = error?.message || "Podcast episodes could not be loaded.";
      }
    })();
    await inFlight;
    inFlight = null;
    if (options.rerender !== false && isActive()) renderPodcastSurface();
  }

  function replaceEpisode(next) {
    const index = state.episodes.findIndex((episode) => episode.id === next.id);
    if (index >= 0) state.episodes[index] = next;
    else state.episodes.unshift(next);
  }

  // A PUT answers with the episode alone; keep the Card summary it had
  // unless the link itself changed.
  function mergeSaved(previous, saved) {
    const { cardSync, ...episode } = saved;
    const card = episode.cardId && episode.cardId === previous.cardId ? previous.card : null;
    return { episode: { ...episode, card }, cardSync };
  }

  const actions = {
    edit(episode) {
      state.editingId = episode.id;
      state.notice = null;
      renderPodcastSurface({ focusDetail: true });
    },
    cancelEdit() {
      state.editingId = "";
      renderPodcastSurface({ focusDetail: true });
    },
    async update(episode, changes) {
      const saved = await request(apiUrl(`/api/podcast-episodes/${enc(episode.id)}`), {
        method: "PUT",
        body: JSON.stringify({ ...changes, version: episode.version }),
      });
      const merged = mergeSaved(episode, saved);
      replaceEpisode(merged.episode);
      state.editingId = "";
      const text = merged.cardSync === "failed"
        ? "Saved. The linked Card did not take the new date or guests; update the Card by hand."
        : changes.status && Object.keys(changes).length === 1
          ? `Marked ${merged.episode.status}.`
          : "Episode saved.";
      state.notice = { id: episode.id, text };
      renderPodcastSurface({ focusDetail: true });
    },
    async createCard(episode) {
      const result = await request(apiUrl(`/api/podcast-episodes/${enc(episode.id)}/card`), {
        method: "POST",
        body: JSON.stringify({ version: episode.version }),
      });
      replaceEpisode({ ...result.episode, card: result.card });
      state.notice = { id: episode.id, text: `Created Card “${result.card?.title || "Podcast"}”.` };
      renderPodcastSurface({ focusDetail: true });
    },
    async reload(id) {
      state.editingId = "";
      state.notice = null;
      await refreshEpisode(id, { rerender: false });
      renderPodcastSurface({ focusDetail: true });
    },
    openEpisode(id) {
      navigateCanonicalWorkspace(`/podcast/${enc(id)}`, viewParams());
    },
  };

  function openCreate(trigger) {
    return openCreateEpisodeDialog({
      documentRef,
      trigger,
      dialogs: getDialogs(),
      load: async (signal) => {
        const payload = await request(apiUrl("/api/podcast-episodes"), signal ? { signal } : {});
        return Array.isArray(payload?.items) ? payload.items : [];
      },
      create: (body) => request(apiUrl("/api/podcast-episodes"), { method: "POST", body: JSON.stringify(body) }),
      onCreated(created) {
        replaceEpisode({ ...created, card: null });
        if (!matchesStatusFilter(created, state.filter)) state.filter = "upcoming";
        state.season = "";
        state.query = "";
        state.notice = { id: created.id, text: "Episode created." };
        navigateCanonicalWorkspace(`/podcast/${enc(created.id)}`, viewParams());
      },
    });
  }

  function createButton(label = "New episode", options = {}) {
    const control = globalThis.dakitCollection.createButton({
      label,
      document: documentRef,
      ...options,
      onClick: (event) => openCreate(event?.currentTarget || control),
    });
    return control;
  }

  function selectEpisode(id) {
    state.editingId = "";
    state.notice = null;
    actions.openEpisode(id);
  }

  function searchInput() {
    const search = element(documentRef, "input", "dk-input podcast-search");
    search.type = "search";
    search.name = "podcast-search";
    search.placeholder = "Search guest or title";
    search.setAttribute("aria-label", "Search episodes by guest or title");
    search.value = state.query;
    search.addEventListener("input", () => {
      state.query = search.value;
      renderPodcastSurface({ focusSearch: true });
    });
    return search;
  }

  // One filter row: stage, season, then search taking the remaining width.
  function renderFilters(tools) {
    const stage = select(documentRef, "stage", STATUS_FILTERS, state.filter);
    stage.classList.add("podcast-status-filter");
    stage.id = "podcast-status-filter";
    stage.setAttribute("aria-label", "Filter episodes by stage");
    stage.addEventListener("change", () => {
      state.filter = stage.value;
      renderPodcastSurface({ focusSelector: ".podcast-status-filter" });
    });
    const seasons = seasonsOf(state.episodes);
    const season = select(
      documentRef,
      "season",
      [["", "All seasons"], ...seasons.map((value) => [String(value), `Season ${value}`])],
      state.season,
    );
    season.classList.add("podcast-season-filter");
    season.setAttribute("aria-label", "Filter episodes by season");
    season.addEventListener("change", () => {
      state.season = season.value;
      renderPodcastSurface({ focusSelector: ".podcast-season-filter" });
    });
    tools.append(stage, season, searchInput());
  }

  function renderRow(episode, flag = null) {
    const item = element(documentRef, "li");
    const row = element(documentRef, "a", "dk-split__item podcast-row");
    row.href = `/podcast/${enc(episode.id)}${currentView() === "seasons" ? "?view=seasons" : ""}`;
    row.dataset.episodeId = episode.id;
    const name = element(documentRef, "span", "dk-split__name");
    const code = episodeCode(episode);
    if (code) name.append(element(documentRef, "span", "dk-mono podcast-row__code", code));
    name.append(element(documentRef, "span", "podcast-row__summary", episodeSummary(episode)));
    const meta = element(documentRef, "span", "dk-split__meta");
    meta.append(statusChip(documentRef, episode.status));
    const assignmentState = releaseAssignmentState(episode);
    const assignment = element(
      documentRef,
      "span",
      `dk-badge podcast-release-assignment podcast-release-assignment--${assignmentState}`,
      releaseAssignmentLabel(assignmentState),
    );
    assignment.dataset.assignment = assignmentState;
    meta.append(assignment);
    if (flag) {
      const late = element(documentRef, "span", "dk-badge dk-badge--warning podcast-row__flag", flag.kind === "stale" ? "Stuck" : "Late");
      late.title = flag.text;
      meta.append(late);
    }
    const date = episodeKeyDate(episode);
    if (date.value) {
      const when = element(documentRef, "span", "podcast-row__date");
      when.append(
        element(documentRef, "span", "", date.kind === "recording" ? "Rec" : "Out"),
        element(documentRef, "span", "dk-mono", formatDate(date.value)),
      );
      when.title = `${date.kind === "recording" ? "Recording" : "Release"} date ${date.value}`;
      meta.append(when);
    }
    row.append(name, meta);
    row.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button > 0) return;
      event.preventDefault();
      selectEpisode(episode.id);
    });
    item.append(row);
    return item;
  }

  function renderList(view, grid) {
    // No pane header: the view tab names the list and New episode sits in
    // the page header, so the pane opens straight on its filter row.
    const pane = element(documentRef, "section", "dk-split__list podcast-list");
    pane.setAttribute("aria-label", view === "seasons" ? "Seasons / Episodes" : "Pipeline");
    const tools = element(documentRef, "div", "dk-split__tools podcast-tools");
    if (view === "seasons") tools.append(searchInput());
    else renderFilters(tools);
    pane.append(tools);
    // The list grows with its rows and the page scrolls (podcast.css).
    const scroll = element(documentRef, "div", "dk-split__scroll podcast-list-scroll");
    if (view === "seasons") {
      scroll.classList.add("podcast-seasons-scroll");
      renderSeasonsOverview(scroll, {
        documentRef, grid, query: state.query, onSelect: selectEpisode, renderRow,
      });
      pane.append(scroll);
      return pane;
    }
    const pipelineEpisodes = state.episodes.filter(
      (episode) => episode.status !== "published" && episode.status !== "cancelled",
    );
    const shown = filterEpisodes(pipelineEpisodes, { status: state.filter, season: state.season, query: state.query });
    if (!shown.length) {
      const filtered = state.query || state.season || state.filter !== "upcoming";
      const empty = filtered
        ? emptyState(documentRef, "No matches", "Try another season, status or search.")
        : emptyState(documentRef, "Pipeline is clear", "No new or planned episodes are waiting. Add the next guest with New episode.");
      empty.classList.add("dk-empty--compact");
      scroll.append(empty);
    }
    for (const group of groupEpisodes(shown)) {
      const section = element(documentRef, "section", "podcast-group");
      section.dataset.group = group.id;
      const label = element(documentRef, "h3", "podcast-group__label", group.label);
      label.id = `podcast-group-${group.id}`;
      const list = element(documentRef, "ul", "dk-split__items");
      list.setAttribute("aria-labelledby", label.id);
      for (const episode of group.episodes) list.append(renderRow(episode, episodeFlag(episode, today())));
      section.append(label, list);
      scroll.append(section);
    }
    pane.append(scroll);
    return pane;
  }

  function renderViewTabs(schedule) {
    const nav = element(documentRef, "nav", "dk-tabs dk-tabs--sm podcast-views");
    nav.setAttribute("aria-label", "Podcast views");
    const current = schedule ? "schedule" : currentView();
    for (const [view, label] of [["pipeline", "Pipeline"], ["seasons", "Seasons / Episodes"], ["schedule", "Schedule"]]) {
      const path = view === "schedule" ? "/podcast/schedule" : "/podcast";
      const params = view === "seasons" ? { view: "seasons" } : {};
      const tab = element(documentRef, "a", "dk-tab", label);
      tab.href = view === "seasons" ? `${path}?view=seasons` : path;
      tab.dataset.podcastView = view;
      if (view === current) tab.setAttribute("aria-current", "page");
      tab.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button > 0) return;
        event.preventDefault();
        if (view === current) return;
        state.editingId = "";
        navigateCanonicalWorkspace(path, params);
      });
      nav.append(tab);
    }
    return nav;
  }

  function renderUnavailable(root) {
    const retry = element(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      state.error = "";
      renderPodcastSurface();
      refreshPodcastEpisodes();
    });
    const callout = element(documentRef, "div", "dk-callout dk-callout--danger podcast-unavailable");
    callout.setAttribute("role", "alert");
    const body = element(documentRef, "div", "dk-callout__body");
    body.append(
      element(documentRef, "p", "dk-callout__title", "Podcast episodes are unavailable"),
      element(documentRef, "p", "", state.error),
    );
    const buttons = element(documentRef, "div", "dk-callout__actions");
    buttons.append(retry);
    callout.append(body, buttons);
    root.append(callout);
  }

  function renderEmptyRegister(root) {
    const panel = element(documentRef, "section", "podcast-empty-register");
    panel.setAttribute("aria-label", "Episodes");
    panel.append(emptyState(
      documentRef,
      "No episodes yet",
      "Each episode tracks a guest from booking to publication, with its links and the Card that runs it.",
      [createButton("Create the first episode", { variant: "secondary", shortcut: false })],
    ));
    root.append(panel);
  }

  // The open episode's page. It needs only that episode: it is shown at once
  // when the list already read it, else its own read lands on a record-shaped
  // loading state.
  function renderEpisodeRoute(root, id, options) {
    const episode = state.episodes.find((item) => item.id === id) || null;
    const view = { documentRef, listHref: listHref() };
    if (state.unavailable && state.unavailable.id !== id) state.unavailable = null;
    if (!episode && !state.unavailable) {
      if (!episodeFlight) refreshEpisode(id);
      renderEpisodeLoading(root, view);
      documentList.replaceChildren(root);
      return;
    }
    if (!episode) {
      renderEpisodeUnavailable(root, {
        ...view,
        error: state.unavailable.error || "",
        onRetry() {
          state.unavailable = null;
          renderPodcastSurface();
        },
      });
      documentList.replaceChildren(root);
      return;
    }
    if (state.editingId && state.editingId !== id) state.editingId = "";
    renderEpisodePage(root, {
      ...view,
      episode,
      editing: state.editingId === id,
      notice: state.notice?.id === id ? state.notice.text : null,
      actions,
      today: today(),
    });
    documentList.replaceChildren(root);
    if (options.focusDetail) {
      (root.querySelector("[data-dk-autofocus]") || root.querySelector(".dk-record__title"))?.focus?.({ preventScroll: true });
    }
  }

  function renderPodcastSurface(options = {}) {
    documentList.classList.remove("is-operations-home");
    documentList.classList.remove("is-unified-search");
    documentList.classList.add("is-podcast-surface");
    setRouteTitle("Podcast");
    const root = element(documentRef, "div", "podcast-surface dk-fill");
    const schedule = isScheduleRoute();
    const routeId = schedule ? "" : routeEpisodeId();
    if (routeId) {
      renderEpisodeRoute(root, routeId, options);
      return;
    }
    state.editingId = "";
    if (!state.loaded && !state.error && !inFlight) refreshPodcastEpisodes();

    root.append(createPageHeader({ title: "Podcast", className: "podcast-header", actions: [createButton()], documentRef }));
    root.append(renderViewTabs(schedule));
    if (state.error && !state.loaded) {
      renderUnavailable(root);
      documentList.replaceChildren(root);
      return;
    }
    if (!state.loaded) {
      const loading = element(documentRef, "div", "podcast-loading");
      loading.setAttribute("role", "status");
      loading.append(element(documentRef, "span", "dk-spinner"), element(documentRef, "span", "", "Loading episodes…"));
      root.append(loading);
      documentList.replaceChildren(root);
      return;
    }
    if (schedule) {
      if (state.error) renderUnavailable(root);
      renderSchedule(root, { documentRef, episodes: state.episodes, actions });
      documentList.replaceChildren(root);
      return;
    }
    if (!state.episodes.length) {
      renderEmptyRegister(root);
      documentList.replaceChildren(root);
      return;
    }
    if (state.error) renderUnavailable(root);

    const view = currentView();
    const grid = view === "seasons" ? buildSeasonGrid(state.episodes, today()) : null;
    // The lists keep the kit's list pane and rows; an episode opens as its own page.
    const split = element(documentRef, "div", "dk-split podcast-split");
    split.dataset.view = "list";
    split.append(renderList(view, grid));
    state.notice = null;
    root.append(split);
    documentList.replaceChildren(root);

    if (options.focusSearch) {
      const search = root.querySelector(".podcast-search");
      search?.focus?.();
      search?.setSelectionRange?.(state.query.length, state.query.length);
    }
    if (options.focusSelector) root.querySelector(options.focusSelector)?.focus?.();
  }

  return { refreshPodcastEpisodes, renderPodcastSurface };
}

import test from "node:test";
import assert from "node:assert/strict";
import { createCampaignsSurface, campaignPath, ARCHIVE_PAGE_SIZE } from "../src/surfaces/campaigns.js";
import {
  assessCampaign,
  campaignNext,
  campaignState,
  channelsLine,
  countsLine,
  runLine,
  deliveryLine,
  platformDelivery,
  firstLine,
  nextLine,
  trackPercent,
  trackSlots,
  unitStatus,
} from "../src/surfaces/campaigns-model.js";
import { parseWorkspaceLocation } from "../src/core/workspace.js";

const TODAY = "2026-12-03";

// Sanitized fixtures shaped like GET /api/promotion/campaigns items.
const unit = (id, fields) => ({
  id, channel: "alexey-social", title: `Post ${id}`, body: `Text of ${id}`, status: "draft", version: 1, ...fields,
});
const webinar = {
  key: "card:webinar-1",
  kind: "webinar",
  kindLabel: "Webinar",
  title: "Example webinar with a guest · 1a2b3c4d",
  date: "2026-12-09",
  href: "/cards?cardId=webinar-1",
  cardId: "webinar-1",
  promotion: "required",
  playbook: { id: "course-event", name: "Course-related event" },
  coverage: {
    expected: 4,
    planned: 2,
    missed: 1,
    steps: [
      { key: "announcement-alexey", stage: "announcement", channel: "alexey-social", date: "2026-11-29", unitId: null, state: "missed" },
      { key: "education-alexey", stage: "education", channel: "alexey-social", date: "2026-12-03", unitId: null, state: "open" },
      { key: "reminder-alexey", stage: "reminder", channel: "alexey-social", date: "2026-12-07", unitId: "u1", state: "planned" },
      { key: "reminder-slack", stage: "reminder", channel: "dtc-slack", date: "2026-12-07", unitId: "u2", state: "planned" },
    ],
    next: { key: "education-alexey", stage: "education", channel: "alexey-social", date: "2026-12-03" },
    dueInDays: 0,
  },
  units: [
    unit("u1", { plannedDate: "2026-12-07", plannedTime: "15:00", body: "LinkedIn\nJoin us on Wednesday\n\nX\nJoin us" }),
    unit("u2", { channel: "dtc-slack", plannedDate: "2026-12-04", blockedBy: "Orin: needs the link" }),
    unit("u3", { channel: "dtc-newsletter", plannedDate: "2026-12-10", status: "scheduled" }),
    unit("u4", { plannedDate: "2026-12-05", status: "rejected" }),
  ],
};
const launch = {
  key: "standalone:launch-1",
  kind: "launch",
  title: "Example launch",
  date: "2026-12-20",
  promotion: "required",
  playbook: { id: "general-event", name: "General event" },
  coverage: { expected: 7, planned: 7, missed: 0, steps: [], next: null, dueInDays: null },
  units: [unit("l1", { plannedDate: "2026-12-10", status: "approved" })],
};
const later = {
  ...launch,
  key: "standalone:launch-2",
  title: "Later launch",
  date: "2026-12-30",
  coverage: { ...launch.coverage, planned: 1, next: { key: "a", stage: "announcement", channel: "dtc-social", date: "2026-12-20" }, dueInDays: 17 },
};

test("unit status names what a post waits on", () => {
  assert.equal(unitStatus({ status: "draft", body: "x" }).label, "Needs review");
  assert.equal(unitStatus({ status: "draft", body: "" }).label, "No text yet");
  assert.equal(unitStatus({ status: "changes-requested", body: "x" }).label, "With Mira");
  assert.equal(unitStatus({ status: "approved", body: "x" }).label, "Approved");
  assert.deepEqual(
    unitStatus({ status: "approved", body: "x", queueHold: "Missing approval evidence; require explicit review" }),
    { bucket: "approved", label: "Unverified approval", tone: "warning", dot: "warning", title: "Missing approval evidence; require explicit review" },
  );
  assert.equal(unitStatus({ status: "draft", body: "x", changeRequest: { revisedAt: "t" } }).label, "Revised");
  assert.equal(unitStatus({ status: "draft", body: "x", blockedBy: "Orin" }).label, "Waiting on Orin");
  assert.equal(unitStatus({ status: "approved", body: "x", blockedBy: "Orin" }).label, "Approved");
  assert.equal(unitStatus({ status: "draft", body: "x", blockedBy: "reject or delete this" }).label, "Dropped");
  assert.equal(unitStatus({ status: "scheduled" }).tone, "success");
});

test("assessment: counts, next post due, coverage line, issues", () => {
  const row = assessCampaign(webinar, TODAY);
  assert.equal(row.units.length, 3, "rejected posts are left out");
  assert.equal(row.daysTo, 6);
  assert.deepEqual(nextLine(row), { tone: "danger", text: "Start today: Education post, Alexey X + LinkedIn" });
  assert.equal(countsLine(row), "3 posts · 1 to review · 1 blocked");
  assert.equal(channelsLine(row), "LinkedIn + X, Slack, newsletter");
  assert.equal(runLine(row), "Dec 4 to Dec 10, 7 days");
  assert.equal(row.leadHint, "Starts 5 days before, plan is 10+");
  assert.deepEqual(row.issues, ["1 blocked, going out tomorrow"]);
  assert.equal(firstLine(webinar.units[0]), "Join us on Wednesday");
  assert.equal(firstLine({ body: "## Live Q&A\n\nMore" }), "Live Q&A");
  assert.equal(nextLine(assessCampaign(later, TODAY)).tone, "neutral");
});

test("track places posts by day offset and counts posts before the axis", () => {
  assert.equal(trackPercent(-21), 0);
  assert.equal(trackPercent(3), 100);
  assert.equal(trackPercent(-40), 0);
  const { slots, early } = trackSlots(assessCampaign({ ...webinar, units: [...webinar.units, unit("old", { plannedDate: "2026-11-01" })] }, TODAY));
  assert.equal(early, 1);
  assert.deepEqual(slots.map((s) => s.offset).sort((a, b) => a - b), [-5, -2, 1]);
});

test("routes: /campaigns with scope and page, /campaigns/<key> keeps the key", () => {
  const archive = parseWorkspaceLocation("/campaigns?scope=archive&page=2");
  assert.equal(archive.view, "campaigns");
  assert.equal(archive.params.get("page"), "2");
  const detail = parseWorkspaceLocation(campaignPath("card:webinar-1"));
  assert.equal(detail.view, "campaigns");
  assert.equal(detail.params.get("campaignKey"), "card:webinar-1");
  assert.equal(detail.path, "/campaigns/card%3Awebinar-1");
});

// ── Fake DOM ──────────────────────────────────────────────────────────────
class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this._text = "";
    this.value = "";
  }
  set textContent(v) { this._text = String(v ?? ""); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent || "").join(""); }
  append(...nodes) { for (const node of nodes) this.children.push(typeof node === "string" ? { textContent: node } : node); }
  replaceChildren(...nodes) { this._text = ""; this.children = []; this.append(...nodes); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  click(event = {}) { for (const fn of this.listeners.get("click") || []) fn({ button: 0, preventDefault() {}, ...event }); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  all(className) {
    const out = [];
    const visit = (node) => {
      if (!node?.tagName) return;
      if (String(node.className).split(/\s+/).includes(className)) out.push(node);
      for (const child of node.children) visit(child);
    };
    for (const child of this.children) visit(child);
    return out;
  }
}
const fakeDocument = () => ({ createElement: (tag) => new FakeElement(tag), createTextNode: (text) => ({ textContent: String(text) }) });

function mount(path, responses) {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const requests = [];
  const navigations = [];
  const titles = [];
  let route = parseWorkspaceLocation(path);
  const surface = createCampaignsSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => route,
    navigateCanonicalWorkspace: (p, params) => navigations.push([p, params]),
    request: async (url, options) => {
      requests.push([url, options]);
      const answer = responses(url, options);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    setRouteTitle: (t) => titles.push(t),
    todayIsoDate: () => TODAY,
    workApiUrl: (p, params = {}) => {
      const q = new URLSearchParams(params).toString();
      return `${p}${q ? `?${q}` : ""}`;
    },
  });
  return { root, requests, navigations, titles, surface, setRoute: (p) => { route = parseWorkspaceLocation(p); } };
}

const listResponses = (url) => {
  const counts = { current: 3, archive: 45 };
  if (url.includes("scope=current")) return { campaigns: [webinar, later, launch], total: 3, page: 1, pageSize: 100, counts };
  if (url.includes("scope=archive")) return { campaigns: [{ ...launch, key: "standalone:old", date: "2026-11-01", coverage: null }], total: 45, page: 2, pageSize: ARCHIVE_PAGE_SIZE, counts };
  throw new Error(`unexpected ${url}`);
};

test("overview renders Current with tab counts, rows in API order and links to the detail", async () => {
  const m = mount("/campaigns", listResponses);
  await m.surface.renderCampaignsSurface();
  assert.ok(m.requests.some(([url]) => url === "/api/promotion/campaigns?scope=current&page=1&pageSize=100"));
  assert.equal(m.requests.length, 1);
  const tabs = m.root.all("dk-tab");
  assert.deepEqual(tabs.map((t) => [t.textContent, t.getAttribute("aria-checked")]), [["Current3", "true"], ["Archive45", "false"]]);
  const rows = m.root.all("cg-row");
  assert.deepEqual(rows.map((r) => r.dataset.campaignKey), ["card:webinar-1", "standalone:launch-2", "standalone:launch-1"]);
  assert.equal(rows[0].href, "/campaigns/card%3Awebinar-1");
  assert.match(rows[0].textContent, /Example webinar with a guest/);
  assert.doesNotMatch(rows[0].textContent, /1a2b3c4d/);
  assert.match(rows[0].textContent, /2\/41 missed/);
  assert.match(rows[0].textContent, /Start today: Education post, Alexey X \+ LinkedIn/);
  assert.match(rows[2].textContent, /7\/7/);
  rows[0].click();
  assert.deepEqual(m.navigations.at(-1), ["/campaigns/card%3Awebinar-1", {}]);
  tabs[1].click();
  assert.deepEqual(m.navigations.at(-1), ["/campaigns", { scope: "archive" }]);
  assert.equal(m.root.all("cg-pager").length, 0);
});

test("archive pages through past campaigns with dakit pager controls", async () => {
  const m = mount("/campaigns?scope=archive&page=2", listResponses);
  await m.surface.renderCampaignsSurface();
  assert.ok(m.requests.some(([url]) => url === "/api/promotion/campaigns?scope=archive&page=2&pageSize=20"));
  const pager = m.root.all("cg-pager")[0];
  assert.match(pager.textContent, /21–40 of 45/);
  const [prev, next] = pager.children.filter((c) => c.tagName === "BUTTON");
  assert.equal(prev.disabled, false);
  assert.equal(next.disabled, false);
  next.click();
  assert.deepEqual(m.navigations.at(-1), ["/campaigns", { scope: "archive", page: "3" }]);
  prev.click();
  assert.deepEqual(m.navigations.at(-1), ["/campaigns", { scope: "archive" }]);
  assert.match(m.root.all("cg-row")[0].textContent, /no playbook/);
});

test("detail is a record: way back, one state, the next step once, posts, then the playbook as a closed row", async () => {
  const m = mount(campaignPath("card:webinar-1"), (url) => {
    assert.equal(url, "/api/promotion/campaigns/card%3Awebinar-1");
    return { campaign: webinar };
  });
  await m.surface.renderCampaignsSurface();
  const record = m.root.all("dk-record")[0];
  const text = record.textContent;
  // Head: the way back named after the list, kind and Card as context, the name, one badge, the date.
  const back = record.all("dk-record__back")[0];
  assert.equal(back.textContent, "Campaigns");
  assert.equal(back.getAttribute("href"), "/campaigns");
  const context = record.all("dk-record__context")[0];
  assert.equal(context.textContent, "Webinar · Card");
  assert.equal(record.all("dk-record__title")[0].textContent, "Example webinar with a guest");
  const state = record.all("dk-record__state")[0];
  assert.deepEqual(state.all("dk-badge").map((b) => b.textContent), ["Needs attention"]);
  assert.deepEqual(state.all("dk-record__fact").map((f) => f.textContent), ["Wed 9 Dec", "in 6 days"]);
  // The Card is a dialog over this campaign, opened by the application's link
  // handler: the surface does not take the click and leave for the Cards board.
  const cardLink = context.children.find((c) => c.tagName === "A");
  assert.equal(cardLink.href, "/cards?cardId=webinar-1");
  const before = m.navigations.length;
  let prevented = false;
  cardLink.click({ preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(m.navigations.length, before);

  // The next step is said once and carries the page's one filled button.
  const next = record.all("dk-next")[0];
  assert.equal(next.all("dk-next__text")[0].textContent, "1 draft to review");
  assert.equal(next.all("dk-next__meta")[0].textContent, "1 blocked, going out tomorrow");
  const primary = record.all("dk-button--primary");
  assert.deepEqual(primary.map((b) => b.textContent), ["Review 1 post"]);
  assert.equal(primary[0].getAttribute("href"), "/content?campaign=card%3Awebinar-1");
  assert.deepEqual(record.all("dk-record__actions")[0].all("dk-button--secondary").map((b) => b.textContent), ["Add post"]);
  assert.equal(text.split("1 draft to review").length, 2, "the step is not repeated in the facts");
  assert.equal(text.split("Needs attention").length, 2, "the state is said once");

  // Facts once, as a label/value list.
  const dl = record.all("dk-dl")[0];
  assert.deepEqual(dl.children.map((c) => c.textContent), [
    "Channels", "LinkedIn + X, Slack, newsletter", "Posts run", "Dec 4 to Dec 10, 7 days", "Lead time", "Starts 5 days before, plan is 10+",
  ]);

  // Contents: the posts register, each post linking to the review desk.
  const posts = record.all("cg-posts")[0].children;
  assert.deepEqual(posts.map((li) => li.dataset.unitId || "event"), ["u2", "u1", "event", "u3"]);
  assert.match(posts[1].textContent, /Dec 7 15:00/);
  assert.match(posts[1].textContent, /Join us on Wednesday/);
  assert.equal(record.all("cg-pauth").map((n) => n.textContent).join("|"), "Manual|Typefully|Manual");
  assert.equal(record.all("cg-post")[0].href, "/content?post=u2");
  assert.match(record.all("dk-record__section-meta")[0].textContent, /^3 posts · 1 blocked$/);

  // The playbook checklist is a closed row that says what is inside.
  const playbook = record.all("dk-disclosure")[0];
  assert.notEqual(playbook.open, true);
  assert.equal(playbook.all("dk-disclosure__title")[0].textContent, "Playbook");
  assert.equal(playbook.all("dk-disclosure__meta")[0].textContent, "2 of 4 planned · 1 missed · Course-related event");
  const steps = playbook.all("cg-step");
  assert.deepEqual(steps.map((s) => s.textContent.replace(/\s+/g, " ")), [
    "Nov 29AnnouncementAlexey X + LinkedInMissed",
    "Dec 3Education postAlexey X + LinkedInMissing",
    "Dec 7ReminderAlexey X + LinkedInNeeds review",
    "Dec 7ReminderSlackWaiting on Orin",
  ]);
  assert.equal(record.all("cg-slink")[0].href, "/content?post=u1");
  assert.ok(text.indexOf("Posts") < text.indexOf("Playbook"), "the posts come before the playbook");
});

test("the next step follows the campaign: review first, then the next playbook post, then nothing due", () => {
  const assess = (campaign) => assessCampaign(campaign, TODAY);
  assert.deepEqual(campaignState(assess(launch)), { label: "On plan", tone: "success" });
  assert.equal(campaignNext(assess(launch)).idle, true);
  // No drafts to review: the next playbook post nobody started, with the post to add.
  const step = campaignNext(assess(later));
  assert.equal(step.text, "Announcement for DTC X + LinkedIn");
  assert.equal(step.meta, "Due in 17 days");
  assert.equal(step.action, "add");
  assert.equal(step.step.channel, "dtc-social");
  // A past campaign is over; one that needs no promotion says so.
  const past = assess({ ...launch, date: "2026-11-20", units: [unit("p1", { plannedDate: "2026-11-10", status: "published" })] });
  assert.deepEqual(campaignState(past), { label: "Done", tone: "success" });
  assert.equal(campaignNext(past).idle, true);
  const none = assess({ ...launch, promotion: "not-needed", notNeededReason: "Internal session", units: [] });
  assert.deepEqual(campaignState(none), { label: "No promotion", tone: "" });
  assert.equal(campaignNext(none).meta, "Internal session");
});

test("when the next step is to add a post, its button is the only Add post and opens the form on that post", async () => {
  const m = mount(campaignPath("standalone:launch-2"), () => ({ campaign: later }));
  await m.surface.renderCampaignsSurface();
  const record = m.root.all("dk-record")[0];
  const add = [...record.all("dk-button--primary"), ...record.all("dk-button--secondary")].filter((b) => b.textContent === "Add post");
  assert.equal(add.length, 1);
  assert.match(add[0].className, /dk-button--primary/);
  add[0].click();
  const dialog = m.root.all("cg-add-dialog")[0];
  assert.equal(dialog.open, true);
  const form = dialog.children[0];
  assert.equal(form.all("dk-select")[0].value, "dtc-social");
  assert.equal(form.all("dk-input").find((f) => f.name === "plannedDate").value, "2026-12-20");
  assert.equal(form.all("dk-input").find((f) => f.name === "title").value, "Later launch: Announcement");
});

test("detail Add post creates a unit on this campaign", async () => {
  const m = mount(campaignPath("card:webinar-1"), (url, options) => {
    if (options?.method === "POST") return { unit: { id: "new" } };
    return { campaign: webinar };
  });
  await m.surface.renderCampaignsSurface();
  const dialog = m.root.all("cg-add-dialog")[0];
  const form = dialog.children[0];
  const fields = form.all("dk-input");
  fields.find((f) => f.name === "title").value = "New post";
  form.all("dk-select")[0].value = "dtc-slack";
  for (const fn of form.listeners.get("submit")) await fn({ preventDefault() {} });
  const [url, options] = m.requests.find(([, o]) => o?.method === "POST");
  assert.equal(url, "/api/promotion/units");
  assert.deepEqual(JSON.parse(options.body), { occasionKey: "card:webinar-1", channel: "dtc-slack", title: "New post", plannedDate: "2026-12-09" });
});

test("detail with no playbook has no playbook row; loading, a missing campaign and a failure each say so with the way back", async () => {
  let release;
  const m = mount(campaignPath("standalone:x"), () => new Promise((resolve) => { release = () => resolve({ campaign: { ...launch, playbook: null, coverage: null, units: [] } }); }));
  const rendering = m.surface.renderCampaignsSurface();
  // One loading state, with the way back already there.
  assert.match(m.root.all("cg-pending")[0].innerHTML, /aria-label="Loading campaign"/);
  assert.doesNotMatch(m.root.textContent, /Loading campaign/, "the skeleton is the one loading state");
  assert.equal(m.root.all("dk-record__back")[0].getAttribute("href"), "/campaigns");
  release();
  await rendering;
  assert.equal(m.root.all("cg-planlist").length, 0);
  assert.equal(m.root.all("dk-disclosure").length, 0);
  assert.match(m.root.textContent, /No posts yet/);
  assert.doesNotMatch(m.root.textContent, /Loading/);

  const failed = mount(campaignPath("standalone:y"), () => new Error("The service is unavailable"));
  await failed.surface.renderCampaignsSurface();
  assert.match(failed.root.textContent, /Campaign did not load/);
  assert.match(failed.root.textContent, /The service is unavailable/);
  assert.equal(failed.root.all("dk-record__back")[0].getAttribute("href"), "/campaigns");
  assert.deepEqual(failed.root.all("dk-button").map((b) => b.textContent), ["Retry"]);

  const missing = mount(campaignPath("standalone:z"), () => Object.assign(new Error("Campaign standalone:z not found"), { status: 404 }));
  await missing.surface.renderCampaignsSurface();
  assert.match(missing.root.textContent, /Campaign not found/);
  assert.doesNotMatch(missing.root.textContent, /standalone:z/, "the storage key is not shown");
  assert.equal(missing.root.all("dk-button").length, 0);
});

test("campaign detail shows concise schedule authority labels for all four modes", async () => {
  const mixed = {
    ...webinar,
    units: [
      unit("u-tf", { channel: "alexey-social", scheduleMode: "typefully", plannedDate: "2026-12-04", status: "scheduled" }),
      unit("u-ext", { channel: "maven-broadcast", scheduleMode: "external", externalSchedule: { provider: "maven" }, plannedDate: "2026-12-05", status: "scheduled" }),
      unit("u-auto", { channel: "email", scheduleMode: "dataops-auto", plannedDate: "2026-12-06", status: "scheduled" }),
      unit("u-man", { channel: "dtc-slack", scheduleMode: "manual", plannedDate: "2026-12-07", status: "draft" }),
    ],
  };
  const m = mount(campaignPath("card:webinar-1"), () => ({ campaign: mixed }));
  await m.surface.renderCampaignsSurface();
  assert.deepEqual(
    m.root.all("cg-pauth").map((n) => n.textContent),
    ["Typefully", "External · Maven", "Auto", "Manual"],
  );
});

// Shapes of the existing production units named in Hub note 74 (a09ef4bb, 6df7cee2) and the
// partial Typefully post 8b7f8c7f: ids, channels, statuses and receipts as stored, URLs trimmed.
const shortsPartial = unit("a09ef4bb", {
  channel: "dtc-shorts", status: "draft", plannedDate: "2026-12-05", scheduleMode: "external", body: undefined,
  publishedUrls: { tiktok: "https://www.tiktok.com/@datatalksclub/video/1", youtube: "https://www.youtube.com/shorts/CLMBBtra-7I" },
  blockedBy: "Instagram direct composer awaits an account-wide Meta ads data choice. YouTube and TikTok are already published.",
  externalSchedule: { provider: "youtube", externalId: "CLMBBtra-7I" },
});
const shortsAll = unit("6df7cee2", {
  channel: "dtc-shorts", status: "published", plannedDate: "2026-12-07", scheduleMode: "external",
  publishedUrls: { instagram: "https://www.instagram.com/reel/x/", tiktok: "https://www.tiktok.com/@datatalksclub/video/2", youtube: "https://www.youtube.com/shorts/zMxwIAwDjks" },
  externalSchedule: { provider: "youtube" },
});
const typefullyPartial = unit("8b7f8c7f", {
  channel: "alexey-social", status: "scheduled", plannedDate: "2026-12-09", scheduleMode: "typefully",
  platforms: ["linkedin", "x", "threads", "substack"],
  typefully: {
    syncState: "partial", partialDelivery: true, failedPlatforms: ["threads"], remoteStatus: "error",
    publishedUrls: { linkedin: "https://www.linkedin.com/feed/update/1", substack: "https://substack.com/@a/note/c-1", x: "https://x.com/a/status/1" },
  },
});

test("a partly published short shows which platforms are live and keeps the lifecycle and the blocker", () => {
  const status = unitStatus(shortsPartial);
  assert.equal(status.label, "Partial 2/3");
  assert.equal(status.tone, "warning");
  assert.equal(status.bucket, "mira", "the stored lifecycle is untouched (a draft with no text)");
  assert.equal(status.lifecycle, "No text yet");
  assert.match(status.blocker, /Instagram direct composer/);
  assert.equal(deliveryLine(shortsPartial), "Live: TikTok, YouTube · Pending: Instagram");
  assert.deepEqual(platformDelivery(shortsPartial).platforms.map((p) => [p.key, p.state]),
    [["tiktok", "live"], ["instagram", "pending"], ["youtube", "live"]]);
});

test("a short live on every platform keeps its Published status; one live nowhere is not partial", () => {
  assert.equal(unitStatus(shortsAll).label, "Published");
  assert.equal(platformDelivery(shortsAll), null);
  const none = { ...shortsPartial, publishedUrls: {} };
  assert.equal(platformDelivery(none), null);
  assert.notEqual(unitStatus(none).label, "Partial 0/3");
});

test("a scheduled Typefully post with a failed platform shows partial, naming the live and the failed ones", () => {
  const status = unitStatus(typefullyPartial);
  assert.equal(status.label, "Partial 3/4");
  assert.equal(status.bucket, "scheduled");
  assert.equal(status.lifecycle, "Scheduled");
  assert.equal(deliveryLine(typefullyPartial), "Live: LinkedIn, X, Substack · Failed: Threads");
  // A post with nothing recorded yet reads as before.
  assert.equal(unitStatus({ ...typefullyPartial, typefully: { syncState: "in_sync" } }).label, "Scheduled");
});

test("calendar detail renders partial delivery by platform without changing the stored posts", async () => {
  const campaign = { ...webinar, units: [shortsPartial, shortsAll, typefullyPartial] };
  const before = JSON.stringify(campaign.units);
  const m = mount(campaignPath("card:webinar-1"), () => ({ campaign }));
  await m.surface.renderCampaignsSurface();
  const lines = m.root.all("cg-pauth").map((n) => n.textContent);
  assert.ok(lines.some((line) => line.endsWith("Live: TikTok, YouTube · Pending: Instagram")), lines.join("|"));
  assert.ok(lines.some((line) => line.endsWith("Live: LinkedIn, X, Substack · Failed: Threads")), lines.join("|"));
  assert.equal(lines.filter((line) => /Pending|Failed/.test(line)).length, 2, "the fully published short shows no partial line");
  assert.equal(JSON.stringify(campaign.units), before);
});

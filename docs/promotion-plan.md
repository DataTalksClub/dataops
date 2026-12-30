# Promotion plan

Status: design, 2026-12-02. Intake 04a43902 (Alexey via Mira).

The Promotion plan is one view of everything DataTalks.Club, AI Shipping Labs
and the courses promote. Each **info-occasion** is listed with its **promo
units** across all channels and their statuses. Alexey approves or rejects
units in place. Gaps in coverage are visible before they cost an event its
audience. The motivating failure: a Lightning Lesson on 2026-12-02 had no
promotion, 11 people registered, and it had to be rescheduled.

This document fixes the data model, how it links to Cards, Tasks, playbooks
and copy banks, the approval and queue rules, coverage, and the API and CLI
that Mira uses to keep it in sync with Typefully.

## Vocabulary

- **Info-occasion** (occasion): a reason to promote something on a date. Events
  (webinar, workshop, podcast live stream, office hours, Open-Source
  Spotlight, Book of the Week), Maven Lightning Lessons, course and cohort
  launches, and launches that have no Card at all.
- **Promo unit** (unit): one piece of promotion on one channel. A post on
  Alexey's X, a DTC LinkedIn post, a Relay newsletter mention, a Maven
  broadcast, a Substack issue, a Telegram message, a Slack announcement.
- **Playbook**: a reusable list of unit steps with day offsets relative to the
  occasion date ("main announcement 10 days before on Alexey's X, DTC X,
  Telegram..."). Applying a playbook to an occasion creates its units.
- **Copy bank**: approved, reusable wording kept in the private
  `bots-management` repository (per-course `copy-bank/` folders). DataOps
  stores a *reference* to copy-bank material, never the bank itself, because
  this repository is public.

## Where occasions come from: Cards first

Alexey asked for the link to Cards to be thought through, so the design starts
there.

DataOps already knows almost every occasion. Dated events are Cards, and the
calendar projection (`backend/src/calendar/entities.ts`,
`projectCalendarEntities`) turns event Cards and podcast episodes into dated
entries. The Promotion plan does **not** copy that data. An occasion is
identified by a key that names the entity it is about:

| Key | Occasion | Title and date come from |
|---|---|---|
| `card:<cardId>` | An event, LL, course or cohort Card | The Card (title, `anchorDate`, `eventTime`) via the calendar projection |
| `podcast-episode:<episodeId>` | A podcast live stream | The episode recording date via the calendar projection |
| `standalone:<uuid>` | A launch or anything else without a Card | The stored occasion record |

Consequences:

1. **Nothing gets lost.** Every upcoming event Card appears in the Promotion
   plan automatically, with or without a promo plan. An event with no units is
   exactly the "no posts" gap. Nobody has to remember to register an
   occasion.
2. **One source of truth for the date.** Rescheduling the Card moves the
   occasion, and the 10-day coverage rule follows it. A copy of the date would
   go stale the first time an event moved.
3. **One occasion per Card.** The key is derived from the Card id, so two plans
   for the same event cannot exist. The occasion record for a Card key is
   optional. It is created only when the occasion carries its own metadata
   (notes, playbook, "no promotion needed").
4. **Card types.** The occasion list is the calendar projection's event kinds
   (webinar, workshop, course, maven-ll, office-hours, oss, book-of-the-week,
   podcast recording) plus Cards of the Templates the projection does not show
   but that are promoted: `aishl-workshop`, `maven-cohort`,
   `lightning-lesson-podcast`. These are listed in one constant
   (`PROMOTABLE_EXTRA_CARD_TYPES`). Podcast *releases* are not occasions; the
   episode's promotion belongs to its recording or to a standalone occasion.
5. **Standalone occasions** (`standalone:<uuid>`) cover launches that have no
   Card. They store their own title, date and kind, and may name a related Card
   (`cardId`) for navigation. If the launch later gets a Card, its units are
   moved with the copy operation below and the standalone occasion is deleted.

### Tasks

A unit may link one DataOps Task (`taskId`). Cards already carry promotion
Tasks from their Templates ("announce in the newsletter", "post the
reminder"). The link lets a unit and its Task point at each other, so the
checklist and the plan agree. The link is optional, validated to exist when
set, and shown in the UI as a link to the Task. The Promotion plan does not
close Tasks and Tasks do not change unit status. They are two views of related
work, and coupling their lifecycles would make each harder to reason about.

### Campaign calendar

`/api/campaign-calendar` holds per-cohort campaign rows and a `template`
pseudo-Card that is, in effect, a course playbook. It overlaps with this model.
It is not migrated in this change, because Mira's inventory is the
authoritative list of current promotion and arrives separately. The
sequencing is:

1. Ship the Promotion plan (this change).
2. Import Mira's inventory, plus the campaign calendar rows that are still
   live, as units. The campaign template becomes a playbook.
3. Delete the campaign calendar entity, routes and CLI in one change.
   AGENTS.md forbids keeping both, so step 3 is a follow-up intake rather than
   a permanent second model.

## Data model

All promotion records live in the existing marketing table
(`DATAOPS_MARKETING_TABLE`) in a single partition, `PK = "PROMO"`. The data is
small (hundreds of units). One `Query` reads the whole plan, and no new table
or index is needed. Every record carries `version` for optimistic concurrency.
The [feedback log](#feedback-log) is the one exception: it grows forever, so it
has its own partition, `PK = "PROMO_FEEDBACK"`, and plan reads never load it.

### Occasion record (`SK = OCCASION#<key>`)

```ts
interface PromoOccasion {
  key: string;                 // card:<id> | podcast-episode:<id> | standalone:<uuid>
  title?: string;              // standalone only
  date?: string;               // standalone only, YYYY-MM-DD (Berlin)
  kind?: string;               // standalone only: launch | course | lightning-lesson | event | other
  cardId?: string;             // standalone only: related Card
  promotion?: 'required' | 'not-needed'; // explicit override of the plan default
  notNeededReason?: string;    // required when promotion = not-needed
  playbookId?: string;         // last playbook applied
  notes?: string;
  links?: { label: string; url: string }[];  // e.g. copy-bank folder, Luma page
  version: number; createdAt: string; updatedAt: string; updatedBy: string;
}
```

### Unit record (`SK = UNIT#<id>`)

```ts
interface PromoUnit {
  id: string;
  occasionKey: string;
  covers?: string[];           // additional occasions served by this same unit
  channel: PromoChannel;
  title: string;               // the angle: "Main announcement", "Reminder"
  body?: string;               // the copy, or empty while only planned
  plannedDate: string;         // YYYY-MM-DD (Berlin)
  plannedTime?: string;        // HH:MM (Berlin), optional
  status: 'draft' | 'changes-requested' | 'approved' | 'rejected' | 'scheduled' | 'published';
  origin: { type: 'template' | 'copy-bank' | 'custom'; ref?: string };
  approval?: { mode: 'auto' | 'manual' | 'imported'; by: string; at: string; note?: string };
  rejection?: { by: string; at: string; note?: string };
  changeRequest?: {            // the owner's open request for new copy
    by: string; at: string; body: string;
    previous: { title: string; body?: string };   // the copy the request was made against
    revisedAt?: string; revisedBy?: string;       // stamped when the copy changes
    withdrawnAt?: string; withdrawnBy?: string;   // stamped when an owner reopens the unit before a rewrite
  };
  comments?: { id: string; by: string; at: string; body: string; kind?: 'change-request' }[];
  publishedWithoutApproval?: boolean;
  scheduleMode?: 'typefully' | 'external' | 'dataops-auto' | 'manual';
  needsOccasion?: boolean;     // true for native-only Typefully drafts imported before an occasion is assigned
  typefully?: {
    socialSetId?: string; draftId?: string; postId?: string;
    url?: string; scheduledAt?: string; publishedAt?: string; syncedAt: string;
    syncState?: 'in_sync' | 'conflict' | 'missing_remote' | 'pending_push';
    remoteUpdatedAt?: string;
  };
  externalSchedule?: {         // scheduleMode = 'external' (Maven broadcast, Relay, Substack, etc.)
    provider?: string;
    externalId?: string;
    url?: string;
    scheduledAt?: string;
    publishedAt?: string;
    note?: string;
  };
  autoDispatch?: {             // scheduleMode = 'dataops-auto' (email via emailQueue only)
    status?: string;
    queueId?: string;
    messageId?: string;
    scheduledAt?: string;
    sentAt?: string;
    error?: string;
  };
  externalUrl?: string;        // published link for manual / non-Typefully channels
  taskId?: string;             // linked DataOps Task
  notes?: string;              // working notes for the executor, never part of the approved copy
  blockedBy?: string;          // who or what the unit waits on; keeps it out of the queue, never hides Approve (rule 10)
  target?: string;             // where it goes: Slack channel "#course-mediagen", email audience "AISHL members", Telegram chat
  format?: 'post' | 'article' | 'thread' | 'email' | 'message' | 'video'; // what kind of piece; optional, no default
  copiedFrom?: string;         // unit id this unit was copied from
  media?: {                    // alexey-shorts: the video, in the task-files bucket under promotion-media/<unitId>/
    key: string; name: string; contentType: string; size: number;
    durationSec?: number; width?: number; height?: number;
    posterKey?: string;        // a poster frame the browser captured
    uploadedAt: string; uploadedBy: string;
  };
  publishedUrls?: { tiktok?: string; instagram?: string; youtube?: string };  // alexey-shorts, posted by hand
  versions: {                  // copy history, oldest first; the last is the current body
    n: number;                 // 1, 2, 3, ...
    kind: 'draft' | 'rewrite' | 'edit' | 'restore';
    at: string; by: string;
    body: string;
    note?: string;             // rewrite: the change request it answers
    from?: number;             // restore: the version copied back
  }[];
  version: number; createdAt: string; updatedAt: string; createdBy: string; updatedBy: string;
}
```

A unit's `versions` gain an entry whenever its body changes: `draft` on
create, `rewrite` when the copy changes while changes are requested (Mira's
`revise`, with the request as `note`), `edit` for any other body change, and
`restore` from `POST /api/promotion/units/{id}/restore {n}`, which copies
version `n` back as a new version through the same rules as a PATCH (an
approval is withdrawn, a Typefully-managed draft follows the copy). A title or
date change adds no version. A unit stored before history was kept is served
with one version, its current body (two when a revised change request holds
the earlier copy), and the reconstructed history is stored on its next write.

Channels are a closed vocabulary, so coverage can be counted per channel and
typos cannot create phantom channels.

A Typefully unit's body is the shared text every platform of the post gets.
A platform with its own text gets a section under a heading line ("X",
"X thread 2", "Threads", "Substack"); the shared text then sits under a
"LinkedIn" heading. Editing the shared text changes every platform without its
own section (backend/src/promotion/platformCopy.ts). Writes to Typefully read
the draft first and merge it per platform against the baseline stored at the
last sync (`typefully.copyHashes`, typefullyReconcile.ts): a platform switched on
or a text written in Typefully comes into the unit and is never overwritten;
a platform changed on both sides stops the write with a conflict.

| Channel | Meaning | Typefully |
|---|---|---|
| `alexey-x`, `alexey-linkedin` | Alexey's personal posts | yes |
| `dtc-x`, `dtc-linkedin` | DataTalks.Club posts | yes |
| `alexey-social`, `dtc-social` | One Typefully draft in Alexey's or the DTC set. `alexey-social` posts to LinkedIn, X, Threads and Substack Notes (`unit.platforms`; `ALEXEY_SOCIAL_DEFAULT_PLATFORMS` is all four, and Threads and Substack Notes are always on: Alexey, 2026-12-04; the API refuses a list that lacks any of the four, and a change to a managed unit's platforms patches its unpublished, unscheduled Typefully draft, never a published one); `dtc-social` to LinkedIn and X | yes |
| `alexey-substack` | Alexey's newsletter | no |
| `dtc-newsletter` | DTC weekly newsletter (Relay) | no |
| `maven-broadcast` | Maven broadcast email | no |
| `aishl-newsletter` | AI Shipping Labs newsletter | no |
| `email` | Other mailings (registrant emails) | no |
| `telegram` | Telegram announcements | no |
| `dtc-slack` | DataTalks.Club Slack | no |
| `youtube-community` | YouTube Community post | no |
| `alexey-shorts` | One vertical video for TikTok, Instagram Reels and YouTube Shorts, posted by hand (see [Short videos](#short-videos)) | no |
| `other` | Anything else, described in the title | no |

### Schedule authority (`scheduleMode`)

Every promo unit names one explicit scheduling authority in `scheduleMode`, so
the portal, CLI and operators never guess which system owns delivery:

| `scheduleMode` | Owner & scope | Evidence stored on unit |
|---|---|---|
| `typefully` | Two-way managed with Typefully for Typefully channels (`alexey-x`, `alexey-linkedin`, `alexey-social`, `dtc-x`, `dtc-linkedin`, `dtc-social`). | `typefully` (`socialSetId`, `draftId`, `postId`, `url`, `scheduledAt`, `publishedAt`, `syncState`, `remoteUpdatedAt`). |
| `external` | Scheduled natively in an external platform (e.g. Maven broadcasts, Relay newsletters, Substack) that DataOps does not dispatch directly. | `externalSchedule` (`provider`, `externalId`, `url`, `scheduledAt`, `publishedAt`, `note`). |
| `dataops-auto` | Automatic dispatch owned by DataOps. **Safe scope:** restricted strictly to `email` units dispatched through DataOps's existing `emailQueue` — never speculative Maven, Slack, Telegram or other channel automation. | `autoDispatch` (`status`, `queueId`, `messageId`, `scheduledAt`, `sentAt`, `error`). |
| `manual` | Executed by hand by a person or agent (e.g. Slack, Telegram, YouTube Community, `alexey-shorts`). | `taskId` (linked DataOps Task), `externalUrl` (or `publishedUrls` for `alexey-shorts`). |

### Playbook record (`SK = PLAYBOOK#<id>`)

```ts
interface PromoPlaybook {
  id: string;                  // slug, e.g. course-event
  name: string;
  description?: string;
  sourceRef?: string;          // where the playbook is defined, e.g. bots-management:<path>
  steps: {
    key: string;               // stable within the playbook: main-announcement
    offsetDays: number;        // relative to the occasion date; -10 = ten days before
    channel: PromoChannel;
    title: string;
    copyRef?: string;          // copy-bank reference for the wording
  }[];
  version: number; createdAt: string; updatedAt: string;
}
```

Playbooks are data, created and updated through the API and CLI, because their
content (channel plans, copy-bank paths) is operational knowledge that belongs
with Mira and the private repositories, not in this public code.

### Feedback log

Records `PK = PROMO_FEEDBACK`, `SK = FEEDBACK#<at>#<id>`. Every piece of reviewer feedback on a unit is appended to the log, kept for
refining the post-writing skills. Entries are never updated or deleted, and
they outlive the unit: deleting a unit leaves its feedback in the log. Each
entry is written in the same DynamoDB transaction as the unit change that
caused it, so a change is never saved without its entry.

| `kind` | Written when |
|---|---|
| `change-request` | An owner requests changes. `note` is the request as sent; `quotes` are its inline comments on selected text |
| `comment` | Anyone comments on the unit |
| `rejection` | An owner rejects (`note` may be absent) |
| `approval` | An owner approves; `approvedAs` is `as-written`, or `after-owner-edit` when the current copy is the approver's own edit or restore |
| `edit` | An owner changes the title or body; `before` and `copy` are the copies on either side |
| `rewrite` | The writer revises the copy against an open change request; `note` is the request |
| `restore` | Anyone restores an older version (`restoredFrom`) |
| `reopen` | An owner moves a decided unit back to review |

```ts
interface PromoFeedback {
  id: string; at: string; kind: FeedbackKind; by: string; unitId: string;
  note?: string;
  quotes?: { text: string; comment?: string }[];
  commentId?: string;              // the thread entry the same event left on the unit
  copy: { n: number; title: string; body: string };   // what the feedback is about (edit/rewrite/restore: the result)
  before?: { n: number; title: string; body: string }; // edit/rewrite/restore: the copy before
  restoredFrom?: number;
  approvedAs?: 'as-written' | 'after-owner-edit';
  statusBefore: UnitStatus | null; statusAfter: UnitStatus | null;
  channel: string; account: 'alexey' | 'dtc' | null; socialSetId?: string;
  format?: UnitFormat; target?: string;
  occasionKey: string; campaign: string; plannedDate: string;
  draftBy: string; origin: PromoOrigin;  // who wrote versions[0], and where the copy came from
  source?: 'backfill';                   // reconstructed from units that predate the log
}
```

A rejection note is also left on the unit's thread as a comment with
`kind: 'rejection'`, so it stays visible after a later approval or reopen
clears `rejection`.

`GET /api/promotion/feedback?since&until&kind&channel&by&limit&cursor` reads
the log oldest first. `since` and `until` are inclusive dates or ISO times;
`kind`, `channel` and `by` take comma-separated values; `limit` is at most 500
(default 100). The answer is `{entries, nextCursor}`: pass `nextCursor` back as
`cursor` until it is `null`. `dataops promotion feedback --jsonl` prints the
whole log as one JSON object per line.

## Statuses, approval and the queue

The UI shows one status per unit:

| Status | Shown as | Meaning |
|---|---|---|
| `draft` | Draft, awaiting Alexey | Custom copy nobody has approved yet. With `changeRequest.revisedAt` set it is a revision ("Revised") |
| `changes-requested` | Changes requested | Alexey asked for new copy. Mira's to-do; never queued |
| `approved` | Approved | Enters the queue when unblocked |
| `rejected` | Rejected | Alexey said no. Never queued |
| `scheduled` | Scheduled | Scheduled in Typefully or the channel's own tool |
| `published` | Published | Happened |

Rules, enforced by the backend and not only by the UI:

1. **Template and copy-bank units are approved on creation.** A unit whose
   `origin.type` is `template` or `copy-bank` (a `ref` is required) is created
   `approved` with `approval.mode = auto`. Units
   created by applying a playbook have origin `template` with
   `ref = playbook:<id>#<step>` (or the step's `copyRef` as `copy-bank`).
2. **Custom units start as drafts** and are not queued until approved.
3. **Only an owner approves or rejects.** An owner is an admin signed in
   personally as one of the owner identities (the same predicate as newsletter
   approval: browser session or the CLI's personal login, never a scoped API
   token). Mira's service token can create, edit and sync units, but cannot
   approve them.
4. **Approval is for specific copy.** Changing `title` or `body` of an approved
   unit withdraws the approval (back to `draft`) and makes its origin `custom`,
   unless the change itself names a template or copy-bank origin. Re-timing a
   unit (`plannedDate`, `plannedTime`) keeps the approval.
5. **Scheduling needs approval.** Moving a unit to `scheduled` is refused with
   `409 not_approved` unless it is `approved` (or already `scheduled`). This is
   the gate that keeps unapproved copy out of Typefully's queue.
6. **Publication is a fact.** `published` is always recorded, because refusing
   to record something that already went out would hide it. If the unit was
   never approved, the unit is flagged `publishedWithoutApproval` and the UI
   shows it.
7. **Rejecting** works from `draft`, `changes-requested`, `approved` or
   `scheduled`. A rejected unit that still has a Typefully schedule is listed
   as a sync problem so Mira unschedules it.
8. **Requesting changes** (owner only, same rule as approve) works from
   `draft`, `approved` or `scheduled` and needs a `body` saying what should
   change. The unit becomes `changes-requested`, any approval is withdrawn,
   `changeRequest` records the request with the current copy as `previous`,
   and the text is appended to `comments` with `kind: 'change-request'` so the
   history survives. A new request on a revised draft replaces the old one.
9. **Revising.** A `title` or `body` change on a `changes-requested` unit sets
   it back to `draft` and stamps `changeRequest.revisedAt` and `revisedBy`.
   Other edits leave it `changes-requested`. Approving it (allowed straight
   from `changes-requested`) or rejecting it clears `changeRequest`.
10. **A blocker never hides Approve** (intake ab05c695). `blockedBy` keeps a
    unit out of the queue and a blocked draft out of the review feed, but an
    owner still approves a `draft`, `changes-requested` or `rejected` unit
    that has one. The approval clears the blocker in the same step, so the
    unit is queued (and scheduled in Typefully) instead of being left
    approved-but-blocked. The unit card shows the reason in a Blocked callout
    with **Clear blocker** (`PATCH { blockedBy: null }`), which keeps the
    status: a draft stays a draft, an approved unit enters the queue.

`GET /api/promotion/requests` returns the `changes-requested` units, oldest
request first: Mira's to-do list.

`GET /api/promotion/queue` returns approved, unblocked units ordered by planned
date. A blocked or superseded unit keeps its approval and leaves the queue.

## Coverage and gaps

Coverage is computed on read from the occasions in the window (default: from
14 days ago to 90 days ahead), so it never goes stale:

| Gap | Rule | Severity |
|---|---|---|
| `no-posts` | Upcoming occasion with no unit that is not rejected | danger |
| `late-start` | The earliest non-rejected unit is planned less than 10 days before the occasion date, or after the issue date for the Weekly newsletter | warning, or danger when under 3 days |
| `awaiting-approval` | A draft is planned within the next 3 days | warning |
| `withdrawn-but-scheduled` | A `rejected` or `changes-requested` unit still has an unpublished Typefully schedule | danger |
| `target-missing` | A non-rejected, unpublished unit planned today or later on `dtc-slack`, `email`, `maven-broadcast`, `dtc-newsletter`, `aishl-newsletter` or `telegram` has no `target` (`unitIds` lists them) | warning |

`target` is a free, trimmed string of at most 200 characters, set on create
or PATCH (`dataops promotion create|update --target TEXT`, `--target=` clears
it). There is no per-channel vocabulary yet, and nothing guesses a target for
existing units: they show the gap until someone sets one.

`format` is optional and one of `post`, `article`, `thread`, `email`,
`message`, `video` (anything else is 400 `invalid_format`), set on create or
PATCH (`dataops promotion create|update --format F`; `--format=` or `null`
clears it) and returned on the unit. It changes neither the copy history nor
the approval. The Content queue reads it before guessing: `article` gets the
document card ("LinkedIn article" on a LinkedIn channel, or the title prefix's
label), any other format the channel's own replica. Without it the desk falls
back to the title prefix and long-body heuristics. Existing units are not
backfilled.

A unit counts toward coverage for its primary occasion and each key in
`covers`. Overall totals and the queue count it once. The CLI sets the
additional keys with `--covers KEY,KEY` on create or update.

Podcast recordings with no active units default to `not-needed` and can opt
in with `dataops promotion occasion KEY --required`. A `not-needed` occasion
still shows a withdrawn unit with a live Typefully schedule. Coverage gaps
apply from the current date onward.

The gaps are shown in three places. A **Coverage gaps** alert sits at the top
of the section, the occasion row is highlighted, and the sidebar item carries a
count badge. `dataops promotion gaps --json` gives Mira the same list to act
on.

### Playbook coverage

Every occasion in the plan and campaign responses carries `playbook: {id,
name} | null` and `coverage`. The playbook is the occasion's `playbookId`
when set; otherwise it follows the kind: `webinar`, `course`,
`course-deadline`, `course-module-start`, `maven-cohort` and `maven-ll` use
`course-event`, `newsletter*` kinds have none, and every other kind uses
`general-event`.

```ts
coverage: {
  expected: number; planned: number; missed: number;
  steps: { key; stage; channel; date; unitId: string | null; state: 'planned' | 'open' | 'missed' }[];
  next: { key; stage; channel; date } | null;   // the first open step
  dueInDays: number | null;                    // days from today to next.date
} | null
```

A step is `planned` when a non-rejected unit on the same channel family
(`alexey-x`, `alexey-linkedin` and `alexey-social` are one family, the same
for `dtc-*`) is planned within 3 days of the step date; each unit covers one
step, the closest. An uncovered step is `missed` once its date has passed and
`open` until then. `stage` is Announcement, Education post, Reminder or Recap
from the step key, else the step title. Coverage is `null` for an occasion
without a playbook, a date, or with promotion `not-needed`.

## Copying units between occasions

`POST /api/promotion/units/copy` copies selected units, or all non-rejected
units of an occasion, to another occasion. Each copy:

- keeps channel, title, body and origin;
- keeps its offset from the occasion date (a unit 10 days before the source
  event is planned 10 days before the target event), unless dates are given;
- drops Typefully ids, publication data and approvals, then applies the
  creation rule again: template and copy-bank copies are approved, custom copies
  start as drafts that need Alexey;
- records `copiedFrom`.

## API

All routes need a signed-in actor (`work-read` for GET, `work-write` for
writes). Approve, reject, request changes and reopen also need an owner (rule 3).

| Method and path | Purpose |
|---|---|
| `GET /api/promotion/plan?from&to` | Occasions in the window with units, coverage gaps, counts by status |
| `GET /api/promotion/campaigns?scope=current\|archive&page=1&pageSize=20` | `{campaigns, total, page, pageSize, counts: {current, archive}}`. A campaign is a dated occasion that is promoted or has posts, with its units, `playbook`, `coverage` and `summary: {posts, toReview, blocked}`. `current` (dated today or later) is ordered by `coverage.dueInDays`, then date; `archive` newest first. `pageSize` is at most 100 |
| `GET /api/promotion/campaigns/{key}` | `{campaign}`: one campaign by occasion key, whatever its date |
| `GET /api/promotion/queue` | Approved, unblocked units waiting to be scheduled |
| `GET /api/promotion/requests` | `{units}`: `changes-requested` units, oldest request first |
| `GET /api/promotion/channels` | The channel vocabulary |
| `GET /api/promotion/feedback?since&until&kind&channel&by&limit&cursor` | `{entries, nextCursor}`: the [feedback log](#feedback-log), oldest first |
| `GET /api/promotion/units?occasion&status&channel&scheduleMode&unassigned&from&to` | Units by filter (including `scheduleMode` and `unassigned=true` for `needsOccasion` units) |
| `PUT /api/promotion/occasions/{key}` | Create or update an occasion record (standalone or card metadata) |
| `DELETE /api/promotion/occasions/{key}?version` | Delete a standalone occasion with no units |
| `POST /api/promotion/occasions/{key}/apply-playbook` | `{playbookId}` create the playbook's units (idempotent per step) |
| `POST /api/promotion/units` | Create a unit |
| `GET /api/promotion/units/{id}` | One unit |
| `PATCH /api/promotion/units/{id}` | Update fields (`version` required) |
| `POST /api/promotion/units/{id}/restore` | `{n, version?}`: make version `n` the current copy again, as a new `restore` version |
| `DELETE /api/promotion/units/{id}?version` | Delete a unit |
| `POST /api/promotion/units/{id}/approve` | Owner: approve (`{version, note?}`) |
| `POST /api/promotion/units/{id}/reject` | Owner: reject (`{version, note?}`); a note is also left on the thread as a `rejection` comment |
| `POST /api/promotion/units/{id}/request-changes` | Owner: request changes (`{version, body}` → `{unit}`) |
| `POST /api/promotion/units/{id}/reopen` | Owner: move an approved, scheduled, rejected or changes-requested unit back to `draft` for review (`{version}` → `{unit}`). Clears the approval and rejection; an open change request stays with `withdrawnAt`/`withdrawnBy`. A scheduled unit is unscheduled in Typefully when DataOps manages its draft, otherwise refused (409 `typefully_scheduled`); published units are refused (409 `cannot_reopen`). The copy is unchanged, so no version is added |
| `POST /api/promotion/units/{id}/sync` | Record schedule authority, Typefully ids, external schedule evidence, and status (`{scheduleMode?, typefully?, externalSchedule?, status?, externalUrl?}`) |
| `POST /api/promotion/units/{id}/attach-occasion` | Attach an unassigned (`needsOccasion`) imported Typefully unit to an occasion (`{occasionKey, version?}`) |
| `POST /api/promotion/units/{id}/typefully/resolve` | Owner: resolve a Typefully sync conflict (`{resolution: 'keep-dataops' \| 'take-typefully' \| 'unlink', version?}`) |
| `POST /api/promotion/units/{id}/media/upload-url` | `alexey-shorts`: `{name, contentType, size, kind?: 'video' \| 'poster'}` → `{url, key, headers, expiresIn}`, a presigned S3 PUT (send `headers` as given) |
| `PUT /api/promotion/units/{id}/media` | `alexey-shorts`: attach the uploaded video `{key, name, contentType, size?, durationSec?, width?, height?, posterKey?, version?}` → `{unit}` |
| `GET /api/promotion/units/{id}/media` | `alexey-shorts`: `{media, url, downloadUrl, posterUrl?, expiresIn}`, signed playback and download links |
| `POST /api/promotion/units/{id}/published` | `alexey-shorts`: `{platform: 'tiktok' \| 'instagram' \| 'youtube', url, version?}` records a post made by hand (`url: ''` clears it) |
| `POST /api/promotion/units/copy` | Copy units to another occasion |
| `POST /api/promotion/import` | Bulk-create occasions and units, including Typefully schedule timestamps. `dryRun` returns a row-by-row preview |
| `GET/PUT/DELETE /api/promotion/playbooks[/{id}]` | Manage playbooks |
| `GET /api/promotion/typefully/status` | Per-set Typefully sync freshness (`lastSuccessAt`, `cursorUpdatedAt`, `lastError`, `consecutiveFailures`, `nextRetryAt`), conflicted units, and unassigned imported units |
| `GET /api/promotion/typefully/sync?set=ID,ID` | Owner: dry-run two-way sync preview (links, imports, publications, conflicts) without writing |
| `POST /api/promotion/typefully/sync` | Owner: run two-way incremental sync for sets 188312 and 182343 (link confident pairs, pull remote edits/publications, import native-only drafts, surface conflicts, update sync state) (`{socialSetIds?}`) |
| `POST /api/promotion/typefully/link` | Owner: link one Typefully draft to one unit (`{unitId, draftId, socialSetId?, version?}`) |
| `PUT/DELETE /api/promotion/typefully/ignored/{setId}/{draftId}` | Owner: mark a draft as not in DataOps so the sync stops asking, or ask again |

### Short videos

An `alexey-shorts` unit is one vertical video posted to TikTok, Instagram
Reels and YouTube Shorts. Its body holds one caption section per platform,
each under a heading line, as Mira writes LinkedIn and X:

```
TikTok
How I review a week of posts in 30 seconds #buildinpublic

Instagram
Reviewing a week of posts in 30 seconds.

YouTube
Title: Reviewing a week of posts in 30 seconds
The whole review flow, start to finish.
```

The YouTube section's `Title:` line is the Shorts title (100 characters at
most). The caption limits are TikTok 2,200, Instagram 2,200, YouTube
description 5,000.

The video never passes through the Lambda (its payload limit is ~6 MB):
`media/upload-url` signs a PUT straight to the task-files bucket for an
mp4, mov or webm up to 1 GB (or a jpeg/png/webp poster up to 5 MB), the
client PUTs the file, and `PUT media` attaches it after reading the object's
size back from S3, so a unit never points at an upload that did not happen.
The browser captures the duration, the dimensions and a poster frame first;
the CLI (`dataops promotion attach-video <unit> <file>`) uploads the video
alone. An owner can approve a short only once it has a video, and attaching a
different video withdraws an approval.

These platforms have no posting integration yet, so publishing is manual: the
Content queue offers the video download and each caption to copy, and
`published` records each platform's link in `publishedUrls`. The unit is
`published` once all three links are in; clearing one takes it back.

Coverage treats `alexey-shorts` as its own channel family; no playbook asks
for it yet.

### Typefully sync (two-way reconciliation)

An owner's approval clears any blocker and creates a Typefully draft for supported channels that have copy. With a future planned date and time in Europe/Berlin, DataOps schedules the draft and records its ID and scheduled time. Without a time it creates an unscheduled draft. An owner can edit the copy or date/time of an approved unit and update its DataOps-managed draft. Withdrawing approval clears a DataOps-managed schedule.

Two-way reconciliation (`POST /api/promotion/typefully/sync` and `dataops promotion typefully-sync`) keeps sets 188312 and 182343 aligned with DataOps incrementally:

1. **Per-set sync freshness & backoff.** Each social set records `lastSuccessAt`, `cursorUpdatedAt`, `lastError`, `consecutiveFailures`, and `nextRetryAt`. Inspect health anytime with `GET /api/promotion/typefully/status` (`dataops promotion typefully-status`).
2. **Matching & linking.** Every remote draft is classified as **linked** (already linked to a unit), **auto** (confident match by set, platform, word-trigram Dice >= `AUTO_LINK_SCORE`, margin >= `AUTO_LINK_MARGIN`, compatible date within `AUTO_LINK_DAYS`), **ignored** (`TYPEFULLY_IGNORED#<set>#<draft>`), or **review** (listed with best guess and alternatives).
3. **Remote edits, publications, and conflicts.** Linked drafts edited only in Typefully pull their changes into DataOps; published drafts transition the unit to `published` with `publishedAt` and `url`. When both DataOps and Typefully changed since the last synced baseline (`typefully.copyHashes`), the unit is marked `syncState: 'conflict'` and never silently overwritten. Owners resolve conflicts explicitly via `POST /api/promotion/units/{id}/typefully/resolve` (`dataops promotion resolve <unit-id> --resolution keep-dataops|take-typefully|unlink`).
4. **Missing remote drafts.** If a linked draft disappears from Typefully, sync flags it (`missing_remote` / `missing` list) instead of silently unlinking or recreating it.
5. **Native-only draft import & attach-to-occasion.** Drafts created directly in Typefully that do not match an existing DataOps unit (and are not ignored) can be imported into DataOps with `scheduleMode: 'typefully'` and `needsOccasion: true`. List them with `dataops promotion units --unassigned` (or `typefully-status`) and attach each one to its occasion with `POST /api/promotion/units/{id}/attach-occasion` (`dataops promotion attach <unit-id> --occasion <key>`).

For external native schedules (e.g. Maven broadcasts, Relay, Substack) or manual post-publication updates, record evidence with `sync`:

1. Read `dataops promotion queue --json`.
2. Record external schedule evidence with `dataops promotion sync <unit> --schedule-mode external --provider maven --external-id <id> --external-scheduled-at <iso> --status scheduled` (or `--typefully-draft <id> --scheduled-at <iso> --status scheduled` for Typefully). DataOps refuses `scheduled` for unapproved units.
3. After publication, record `--status published` with `--typefully-post`/`--typefully-url`, `--external-published-at`, or `--url`.
4. `dataops promotion sync --file <sync.json>` applies many records at once, matching a unit by `unitId` or by `typefully.draftId`.

### Change requests (Mira)

Alexey's "Request changes" is Mira's to-do list. She pulls it at the start of
every run; DataOps has no push channel to her yet.

1. `dataops promotion requests --json` lists the `changes-requested` units,
   oldest request first, each with `changeRequest.body` and the current copy.
2. For each one she writes new copy and runs `dataops promotion revise <unit>
   --body-file new.md [--title T] [--note TEXT]`. That patches the copy (the
   unit returns to `draft` with `changeRequest.revisedAt`, shown as "Revised")
   and posts `--note` as a comment reply.
3. If Mira scheduled the unit by hand, she removes the Typefully schedule and records
   `dataops promotion sync <unit> --scheduled-at=`, which clears the
   `withdrawn-but-scheduled` gap.

The owner side is `dataops promotion request-changes <unit> --body TEXT`.
`dataops promotion reopen <unit>` ("Move back to review" in the Content
queue) takes an approved, rejected or changes-requested unit back to draft;
a request withdrawn this way keeps its text with `withdrawnAt`.

## Import of Mira's inventory

`POST /api/promotion/import` takes `{occasions: [...], units: [...]}`. A unit
names its occasion by key (`card:<id>`) or by the `ref` of a standalone
occasion in the same file. Imported units may carry any status. Historical
`scheduled` and `published` units get `approval.mode = imported` so the
history is honest about the approval it never went through. `dryRun: true`
validates and reports without writing. `dataops promotion import --file
inventory.json [--dry-run]` wraps it, and the CLI also accepts the Markdown
table from `inventory-and-spec.md` (a table with columns occasion, date,
channel, title, status, typefully draft/post, url).

## UI

A **Content queue** item in the Marketing sidebar group opens `/content`, the
review desk described in `docs/promotion-redesign.md`: the queue of ready
drafts beside the post in focus, with versions, diff, in-place editing and
Approve / Request changes / Edit / Reject. `?post=<id>` opens a post and
`?campaign=<key>` filters the queue. Campaigns and their plans live at
`/campaigns`.

## Follow-ups (Alexey via Mira, 2026-12-02)

- **Copy banks move into DataOps.** Copy banks live in `bots-management`
  today and units point at them with `origin.ref`. They should move into
  DataOps gradually, as a section the units pull wording from. The `ref`
  format then names a DataOps copy-bank entry instead of a repository path,
  and the import rewrites existing refs.
- **Campaign rows.** Mira found campaign rows on two Cards (the MediaGen
  parent and Buildcamp Cohort 5). They are migrated into units, and the
  campaign calendar is deleted in the follow-up described above.
- **Typefully snapshots.** Historical inventory Typefully ids came from queue
  snapshots taken on 2026-12-02; ongoing reconciliation runs through two-way
  `typefully-sync` and `typefully-status`.
- **Mira's spec, later items.** Placeholders that re-resolve from the target
  Card on copy, copy lint against the writing rules, standing rules as data
  (Maven items only on Alexey's accounts, course Q&As on Luma only), and a
  low sign-up alert a week before a Lightning Lesson.

## What the content team's workflow adds (analysis, 2026-12-02)

Alexey asked for an analysis of how the DTC content team ran promotion before
Mira took it over, so the tool suits both Mira and the team when they work
together. The analysis covered the team's chat history. It records only
derived requirements here, never messages.

How it ran: requests and approvals went through one chat with Alexey. He
replied fast (minutes, at most hours), and the approval left no record
outside that chat. Posts were batched per week and usually scheduled for the
afternoon. Launches got bursts of posts up to a deadline. Plans lived in
several tools at once (Typefully, docs, sheets, boards). The stated end state
was that agents draft, a person reviews, and the result is scheduled.

The failures that cost reach, and what the plan adds for each, by priority:

| # | Addition | Failure it prevents | Size |
|---|---|---|---|
| 1 | **Missed-publication gap**: a unit still `scheduled` after its planned time, or `approved` but not scheduled two days before its date | A dropped LinkedIn connection that silently skipped a week of posts; a newsletter whose schedule button was never pressed | S |
| 2 | **Ready-for-review step and an assignee per unit**: Mira drafts, a person edits and marks the unit ready, and Alexey's filter shows ready units | Drafts with no clear owner or state; the informal "ready" mark on Typefully drafts | S-M |
| 3 | **Occasion-changed flag**: when the Card's date, time or title changes after approval, the unit goes back for review | Copy scheduled before event details changed, and rescheduled events | S |
| 4 | **Calendar by channel and week, and undated backlog units**: evergreen posts without an occasion; density warnings (two posts on one account in a day, long silences) | Orphan drafts that never got a day, and same-day clashes | M |
| 5 | **Follow-up steps after publishing**: tag people on LinkedIn, cross-post to Substack, repost from the other account | Typefully cannot tag on LinkedIn, so tagging and cross-posting were done by hand and sometimes skipped | S-M |
| 6 | **Recurring series** (weekly newsletter, module and deadline reminders) without a Card for each | Weekly checklist misses | M |
| 7 | **Sponsor deliverables as occasions**: copy due, sign-off, the "sponsored" label, and the report | Sponsor copy arriving late, and empty slots | M-L |
| 8 | **Results on published units** (impressions, clicks) for sponsor reports | Repeated requests for stats | M |

The current design already covers the "nobody announced it" failure (the
`no-posts` and `late-start` gaps), reuse (copy between occasions, playbooks,
copy-bank references), the queue for Mira's Typefully sync, and recorded
approvals in place of approvals that lived only in chat.

## Testing and safety

- Backend tests run against local DynamoDB. They cover the approval rules
  (auto-approve, owner-only approve, scheduling gate, withdrawn approval),
  coverage gaps (no-posts, late-start, not-needed), copy with date shift,
  playbook application, import and sync.
- Unit tests mock Typefully requests. Production smoke checks use throwaway unscheduled drafts and delete them afterward.

### DTC X queue check

The per-account X caps live in `X_POST_LIMITS` in
`backend/src/promotion/platforms.ts`. On the DTC set (182343), use explicit
`X thread 1`, `X thread 2` sections when the X copy needs more than one post.
DataOps measures each post using X's weighted character count and rejects a
post over the cap when saving new copy or sending it to Typefully.

Run the queue check from the repository root with the authenticated DataOps
and Dapier CLIs on PATH and the repository's npm dependencies installed:

```sh
node --import tsx backend/scripts/check-dtc-x-queue.ts
```

Run it during the promotion queue review and after scheduling directly in
Typefully. It reads DataOps units awaiting publication and Dapier's paginated
Typefully scheduled list, including any planned drafts with a future slot.
The check reads draft details so each actual X post is measured separately.
It leaves a deduplicated comment on any matching DataOps unit and writes
the **DTC X queue report** to `.tmp/reports/dtc-x-queue.json` (or to a path
passed as the first argument). The report is also the flag location for a
Typefully draft with no matching unit. It contains IDs, times, lengths, scan
counts and read or recording failures. The command exits 0 for a clean scan,
1 for length flags, and 2 for incomplete checks. It only uses read commands
against Typefully. The separate operator command can cover Typefully's native
queue without running the repository's two-way reconciliation.

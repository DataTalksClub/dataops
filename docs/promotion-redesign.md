# Promotion Page Redesign

Status: design, 2026-12-02. Intake `ba3ffe5a` (Alexey & Mira).

## Problem

1. Clicking **Promotion** in the sidebar routes to `/tasks` because `promotion: "/promotion"` is missing from `WORKSPACE_PATH_BY_VIEW` in `frontend/src/core/workspace.js`.
2. On `/promotion`, Alexey sees a 6-tile stat strip, a wall of red/yellow coverage-gap callouts, and a dense 6-column table inside collapsible occasion cards. Each row truncates `unit.body` to 220 characters and mixes internal metadata (`unit.notes`, `origin.ref`, `standalone:<uuid>`, inventory/template/source-file notes) directly into the content cell. Units without copy show inventory notes as if they were the post. There is no inline edit, no comment action (reject uses `window.prompt`), and no way to focus on units that actually have text ready for Alexey's approval.

## Information Architecture

Promotion lives at `/promotion` (Marketing nav, badge = posts waiting on Alexey). Two tabs, rendered as links in a `.dk-tabs` so each is deep-linkable and the back button works:

1. **Schedule** (`/promotion`, the start page): posts plotted by day, campaigns as milestones.
2. **Review (N)** (`/promotion?view=review`): the approval feed. Not `/promotion/review`: the backend serves knowledge files under `/content/<path>`. N counts revised drafts plus new ready drafts.

The toolbar holds the tabs, the Schedule's `[ Agenda | Month ]` switch (Schedule only), and the **Channel** select. There is no Status select, no "Ready with text only" or "Only campaigns with gaps" checkbox, no page subtitle, and no "Upcoming · N / Recent · N" headers: status shows on every row, and gaps are one strip.

### Schedule

- **Strips** above the agenda, one line:
  - "N to review →" links to `/promotion?view=review` (hidden at 0).
  - "N campaigns have no posts" (campaigns from today on with the `no-posts` gap) filters the agenda to those milestones (`buildAgenda` `gapsOnly: "no-posts"`) and turns into a removable "Campaigns with no posts ×" chip. From Month it switches to the agenda first.
  - "Show campaigns without promotion (N)" toggles the not-needed campaigns, hidden by default.
- **Agenda** (default, `frontend/src/surfaces/promotion-agenda.js`): one timeline from today; an "Earlier" button reveals the past 14 days. Each day has one header, week dividers, its campaign milestones, then its posts by time ("any time" first), capped at 8 rows with "Show N more". A post row expands in place into the unit card (`createUnitCardRenderer`); a milestone expands into its gaps, Open Card, Copy all, and its full run of posts (rejected ones struck through). Campaigns without a date sit in a "No date" group at the end.
- **Month** (`?view=month`, `frontend/src/surfaces/promotion-month.js`): a Monday-start grid with up to 3 post chips per day plus "+N" and a flag per campaign date; on phones, day numbers with a post count and a milestone dot. It holds no cards. Paging refetches `GET /api/promotion/plan?from&to` for the grid's first and last day. Clicking a day opens the agenda at `?day=YYYY-MM-DD`; clicking a chip opens `?day=YYYY-MM-DD&unit=<id>` with that post expanded.

### URL state on `/promotion`

One `view` param picks what the page shows: none is Schedule as an agenda, `month` is Schedule as Month, `review` is the Review tab. Review and Month never apply at once, so one param is enough.

| Param | Effect |
| --- | --- |
| `campaign=<key>` | Expands that milestone and scrolls to it; reveals "Earlier" when the campaign is in the past. |
| `day=YYYY-MM-DD` | Scrolls to that day in the agenda. |
| `day=…&unit=<id>` | Also expands that post (and the day's hidden tail when the post is past the 8-row cap) and scrolls to it. |
| `view=month` | Shows Month. Ignored when `campaign` or `day` is set: those land on the agenda. |
| `view=review` | Shows the Review tab. |

The old `?occasion=` parameter is gone, with no alias. The unit card's campaign links ("Hireable With AI · Sat 5 Dec", "Also for: …") point at `/promotion?campaign=<key>`.

### Review

Unchanged: **Revised** (copy changed after a change request, with the request quoted and a "Show changes" diff; blocked and empty units never enter Revised even after a revision), **New drafts** (ready drafts with copy, not blocked), then a collapsed **Waiting on Mira** (units in `changes-requested`). The Channel select applies here too. With nothing to approve it shows a `.dk-empty` state.

## Wireframes

### Schedule, agenda (desktop)

```
Promotion
[ Schedule | Review 5 ]   [ Agenda | Month ]   [ Channel v ]
5 to review →   3 campaigns have no posts   [ ] Show campaigns without promotion (14)
[ Earlier ]
WED 2 DEC · TODAY ----------------------------------------------------
 [Event] Hireable With AI sessions          2 draft · 5 approved  ! late start
   09:00  in  Alexey LinkedIn  "Tomorrow we open the doors to..."   Hireable   Approved
   12:30  @   DTC newsletter   "Your seat for Wednesday"            Hireable   Draft
   +----------------------------------------------+---------------------+
   |  unit card: preview                          | rail                |
   +----------------------------------------------+---------------------+
              Week of 7 Dec
MON 7 DEC · IN 5 DAYS ------------------------------------------------
 [Course] ML Zoomcamp launch                No posts  ! no posts, 5 days to go
```

### Review (desktop & 360px mobile)

```
+-------------------------------------------------------------------+
| Promotion                                                         |
+-------------------------------------------------------------------+
| [ Schedule | Review 5 ]   [ Channel v ]                           |
+-------------------------------------------------------------------+
| Revised · 1                                                       |
| +---------------------------------------------------------------+ |
| | Post: Hireable With AI sessions    | [Revised] Draft          | |
| |                                    | Alexey's X + LinkedIn    | |
| | +--------------------------------+ | Wed 2 Dec · 09:00        | |
| | | Post preview for the channel:  | | Hireable With AI · 2 Dec | |
| | | full text as it will go out,   | | [ Approve              ] | |
| | | preserving line breaks...      | | [ Request changes      ] | |
| | +--------------------------------+ | [ Edit ]             [⋯] | |
| | [Show changes]                     | Thread · Add a note…     | |
| +---------------------------------------------------------------+ |
| New drafts · 4                                                    |
| > Waiting on Mira · 2                                             |
+-------------------------------------------------------------------+
```

### Unit Card Anatomy

The card is two columns: the post preview is the main column and everything
else sits in a right rail (280px, separated by a neutral 1px `border-left`).
The card is a CSS container; below 840px of card width the rail stacks under
the preview (separated by a `border-top`).

Main column:

1. **Internal title**: unit title as a small muted `h3.promo-unit__title` (`--dk-text-sm`, `--dk-text-muted`). It is never published, so it stays quiet. For email channels the preview shows the title as the subject and the label becomes `dk-visually-hidden`.
2. **Post preview** (`createPostPreview` from `promotion-preview.js`, root `.promo-preview`): the channel-shaped rendering of `unit.body`, never truncated.
   - When `unit.body` is empty/missing: calm muted box (`dk-card--muted .promo-unit__empty`) reading `"No text yet — waiting for copy."`
   - While editing, the inline Edit form (title input + `<textarea class="dk-textarea">` + Save/Cancel) replaces the preview.

Rail (`.promo-unit__rail`), top to bottom:

1. **Status**: `.dk-badge` (`Draft · awaiting Alexey`, `Approved · queued`, `Scheduled`, `Published`, `Rejected`; `Draft · blocked` when `blockedBy` is set, never "awaiting Alexey"), optional `Published without approval` badge, then channel label and planned date/time (`.dk-mono`).
2. **Blocker** (`.promo-unit__blocker`, when `unit.blockedBy` is set; intake ab05c695): a `dk-callout--warning` reading **Blocked**, the reason in Mira's words, and one sentence on what it holds the unit out of: "Not in Review until the blocker is cleared." on a draft, "Out of the queue until the blocker is cleared." on an approved unit. Where the viewer can approve this unit it adds "Approving clears it too." **Clear blocker** (`dk-button--secondary dk-button--sm`) sits under the text at the full rail width and PATCHes `blockedBy: null`; the unit keeps its status. The callout explains; it never hides **Approve** or **Request changes** from an owner.
3. **Context**: in **Review** and in agenda rows, the campaign link (`<campaign title> · <date>`, to `/content?campaign=<key>`); when `unit.covers` is set, a muted `Also for: <links>` line.
4. **Actions** (`.promo-unit__actions`, two-column grid):
   - **Approve** full width (`.dk-button--primary`, owner only when `draft`, `changes-requested` or `rejected`, with or without a blocker; approving clears the blocker; demoted to secondary while an inline form is open).
   - **Edit**, **Comment**, **Reject** (owner only when `draft`/`approved`/`scheduled`), **Copy to…** (opens `.dk-dialog`) as `.dk-button--secondary`
   - External links (`Post`, `Link`, `Task`) under the buttons.
5. **Note** (`.promo-unit__note`, when `unit.notes` is set): internal metadata (inventory, source file, template, timing notes) as a muted `Note` block, `pre-wrap`, clamped to two lines with a `more`/`less` toggle. No `Details` disclosure: the unit ID is in the ⋯ menu and the blocked reason is the Blocker callout.
6. **Comments** (when `unit.comments?.length` or `unit.rejection?.note` exists) with author and Europe/Berlin timestamp, followed by the inline Comment / Reject forms when open.
7. **Overflow** (`.promo-unit__more`): `⋯` `dk-icon-button` (`aria-label="More"`) opening a `dk-menu` with **Copy unit ID**. Origin, unit ID, occasion key, Typefully IDs, and `copiedFrom` are not shown on the card.

## Dakit Design-Review Checklist Verification

- **No vanity metrics**: No stat strip and no gap banner list; one line of strips points at the work.
- **Segmented view switcher**: `.dk-tabs` route links for `Schedule` / `Review`, and a small `.dk-tabs` for `Agenda` / `Month`.
- **Spacing**: Uses only `--dk-space-*` and role aliases (`--dk-gap-control`, `--dk-gap-block`, `--dk-gap-section`, `--dk-pad-panel`).
- **No accent borders**: Uses neutral 1px `--dk-border-default` borders; status uses tinted fills (`--dk-*-bg`) and `.dk-badge--*`.
- **Mobile-first (360×800)**: Cards stack vertically with zero horizontal scroll; all buttons/selects/inputs scale to `>= 44px` touch targets at `<= 820px` via dakit's responsive rules; dialogs become full-screen sheets at `<= 820px`.
- **Data display**: `.dk-mono` for dates and timings; internal IDs stay off the card; Europe/Berlin timezone for comment timestamps.

## Backend & CLI Contract

- `PromoComment`: `{ id: string, by: string, at: string, body: string }` stored on `PromoUnit.comments?: PromoComment[]`.
- `POST /api/promotion/units/:id/comments`: `{ body, version? }` -> appends comment, returns `201 { unit, comment }`.
- `GET /api/promotion/comments`: optional `?occasion`, `?unitId` -> returns `{ comments: [...] }` sorted newest-first with unit context (`unitId`, `unitTitle`, `occasionKey`, `channel`, `plannedDate`, `status`, `comment`).
- `PATCH /api/promotion/units/:id`: existing endpoint used by inline Edit (`{ version, body, title? }`).
- CLI:
  - `dataops promotion show <unit-id> [--json]`: displays full `body`, `notes`, `blockedBy`, and `comments`.
  - `dataops promotion comments [--occasion KEY] [--unit ID] [--json]`: lists comments across units.
  - `dataops promotion comment <unit-id> --body TEXT [--json]`: adds a comment.

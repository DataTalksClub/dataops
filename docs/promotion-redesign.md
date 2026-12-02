# Promotion Page Redesign

Status: design, 2026-12-02. Intake `ba3ffe5a` (Alexey & Mira).

## Problem

1. Clicking **Promotion** in the sidebar routes to `/tasks` because `promotion: "/promotion"` is missing from `WORKSPACE_PATH_BY_VIEW` in `frontend/src/core/workspace.js`.
2. On `/promotion`, Alexey sees a 6-tile stat strip, a wall of red/yellow coverage-gap callouts, and a dense 6-column table inside collapsible occasion cards. Each row truncates `unit.body` to 220 characters and mixes internal metadata (`unit.notes`, `origin.ref`, `standalone:<uuid>`, inventory/template/source-file notes) directly into the content cell. Units without copy show inventory notes as if they were the post. There is no inline edit, no comment action (reject uses `window.prompt`), and no way to focus on units that actually have text ready for Alexey's approval.

## Information Architecture

Two views switched by a `.dk-tabs` (`role="tablist"`) in the page toolbar:

1. **Needs approval** (default view):
   - Shows only units that are ready for Alexey's decision: `status === "draft"`, not blocked (`!unit.blockedBy`), and with non-empty copy (`Boolean(unit.body?.trim())`).
   - Units without text or marked `blockedBy` stay out of this queue.
   - The `awaiting-approval` coverage gap uses the same rule: blocked (`blockedBy`) drafts never count toward it and never appear in Alexey's queue; they stay visible in **By occasion** with their `Blocked: <reason>` badge so Mira can unblock them.
   - Ordered chronologically by `plannedDate` / `plannedTime`, showing the occasion name and date on each card.
   - Channel filter (`.dk-select`) in the toolbar.
   - If zero units await approval, renders a clean `.dk-empty` state ("Nothing awaiting approval").
2. **By occasion** (full plan):
   - Occasions grouped into **Upcoming** and **Recent**, with collapsible `.dk-card` sections.
   - Coverage gaps are summarized per occasion (and filterable via "Only occasions with gaps") instead of a giant banner list at the top.
   - Toolbar filters: Status (`.dk-select`), Channel (`.dk-select`), "Ready for review only" (`.dk-check`, hides blocked or empty-text units), and "Only occasions with gaps" (`.dk-check`).
   - Inside each occasion, units render as a `.dk-stack` of **unit cards** (same card component as Needs approval, no 6-column table).

## Wireframes

### View 1: Needs approval (desktop & 360px mobile)

```
+-------------------------------------------------------------------+
| Promotion                                                         |
| Review copy ready for approval, or browse the full plan.          |
+-------------------------------------------------------------------+
| [ Needs approval (N) | By occasion ]   [ Channel v ]              |
+-------------------------------------------------------------------+
| +---------------------------------------------------------------+ |
| | Post: Hireable With AI sessions    | [Draft · awaiting Alexey]| |
| |                                    | Alexey's X + LinkedIn    | |
| | +--------------------------------+ | Wed 2 Dec · 09:00        | |
| | | Post preview for the channel:  | | Hireable With AI (2 Dec) | |
| | | full text as it will go out,   | | [ Approve              ] | |
| | | preserving line breaks...      | | [ Edit    ] [ Comment  ] | |
| | |                                | | [ Reject  ] [ Copy to… ] | |
| | +--------------------------------+ | Post · Task              | |
| |                                    | NOTE  needs OK on var. A | |
| |                                    | Alexey · 2 Dec 17:10 —   | |
| |                                    |   Make the hook shorter  | |
| |                                    |                      [⋯] | |
| +---------------------------------------------------------------+ |
+-------------------------------------------------------------------+
```

### View 2: By occasion

```
+-------------------------------------------------------------------+
| Promotion                                                         |
| Review copy ready for approval, or browse the full plan.          |
+-------------------------------------------------------------------+
| [ Needs approval (N) | By occasion ]                              |
| [ Status v ] [ Channel v ] [ ] Ready only  [ ] With gaps only     |
+-------------------------------------------------------------------+
| Upcoming · 4                                                      |
| v Wed 2 Dec (today) · [Event] Hireable With AI sessions  [1 draft]|
|   [!] Promotion starts on the day; plan needs 10+ days            |
|   Open Card · Copy all 2 to…                                      |
|   +-------------------------------------------------------------+ |
|   | (Unit card — same anatomy as above)                         | |
|   +-------------------------------------------------------------+ |
|   +-------------------------------------------------------------+ |
|   | Alexey's Substack   Thu 3 Dec   [Draft]  [Blocked: Orin]    | |
|   | Post: Follow-up                                             | |
|   | (No text yet — waiting for copy.)                           | |
|   | (rail: Approve · Edit · Comment · Reject · Copy to… · ⋯)    | |
|   +-------------------------------------------------------------+ |
+-------------------------------------------------------------------+
```

### Unit Card Anatomy

The card is two columns: the post preview is the main column and everything
else sits in a right rail (280px, separated by a neutral 1px `border-left`).
The card is a CSS container; below 840px of card width the rail stacks under
the preview (separated by a `border-top`).

Main column:

1. **Internal title**: unit title as a small muted `h3.promo-unit__title` (`--dk-text-sm`, `--dk-text-muted`). It is never published, so it stays quiet. For email channels the preview shows the title as the subject and the label becomes `dk-visually-hidden`.
2. **Post preview** (`createPostPreview` from `promotion-preview.js`, root `.promo-preview`, containing exactly one `.promo-unit__copy`): the channel-shaped rendering of `unit.body`, never truncated.
   - When `unit.body` is empty/missing: calm muted box (`dk-card--muted .promo-unit__empty`) reading `"No text yet — waiting for copy."`
   - While editing, the inline Edit form (title input + `<textarea class="dk-textarea">` + Save/Cancel) replaces the preview.

Rail (`.promo-unit__rail`), top to bottom:

1. **Status**: `.dk-badge` (`Draft · awaiting Alexey`, `Approved · queued`, `Scheduled`, `Published`, `Rejected`), optional `Blocked: <reason>` and `Published without approval` badges, then channel label and planned date/time (`.dk-mono`).
2. **Context**: in **Needs approval**, the occasion link (`<occasion title> · <date>`); when `unit.covers` is set, a muted `Also for: <links>` line.
3. **Actions** (`.promo-unit__actions`, two-column grid):
   - **Approve** full width (`.dk-button--primary`, owner only when `draft` or `rejected`; demoted to secondary while an inline form is open)
   - **Edit**, **Comment**, **Reject** (owner only when `draft`/`approved`/`scheduled`), **Copy to…** (opens `.dk-dialog`) as `.dk-button--secondary`
   - External links (`Post`, `Link`, `Task`) under the buttons.
4. **Note** (`.promo-unit__note`, when `unit.notes` is set): muted `Note` block, `pre-wrap`, clamped to 3 lines with a `more`/`less` toggle for long notes.
5. **Comments** (when `unit.comments?.length` or `unit.rejection?.note` exists) with author and Europe/Berlin timestamp, followed by the inline Comment / Reject forms when open.
6. **Overflow** (`.promo-unit__more`): `⋯` `dk-icon-button` (`aria-label="More"`) opening a `dk-menu` with **Copy unit ID**. Origin, unit ID, occasion key, Typefully IDs, and `copiedFrom` are not shown on the card.

## Dakit Design-Review Checklist Verification

- **No vanity metrics**: Removes the 6-tile `.dk-stat-strip` and the giant top-of-page gap banner list. Leads directly with the actionable queue.
- **Segmented view switcher**: Uses `.dk-tabs` (`role="tablist"`) for `Needs approval` / `By occasion`.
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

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
   - The `awaiting-approval` coverage gap uses the same rule: blocked (`blockedBy`) drafts never count toward it and never appear in Alexey's queue; they stay visible in **By occasion** with their `Blocked: <reason>` badge and Details row so Mira can unblock them.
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
| | Alexey's X + LinkedIn   Wed 2 Dec · 09:00   [Draft · awaiting]| |
| | Hireable With AI sessions (Wed 2 Dec)                         | |
| | Post: Hireable With AI sessions                               | |
| |                                                               | |
| | Full post text as it will go out, preserving line breaks...   | |
| |                                                               | |
| | Comments (1):                                                 | |
| |   Alexey · 2 Dec 17:10 — Make the hook shorter                | |
| |                                                               | |
| | [ Approve ]  [ Edit ]  [ Comment ]  [ Reject ]  [ Copy to… ]  | |
| | > Details                                                     | |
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
|   | [ Approve ]  [ Edit ]  [ Comment ]  [ Reject ]  [ Copy to…] | |
|   | > Details                                                   | |
|   +-------------------------------------------------------------+ |
+-------------------------------------------------------------------+
```

### Unit Card Anatomy

1. **Meta header** (`.dk-cluster`): Channel badge/label, planned date & time (`.dk-mono` for time/date), status `.dk-badge` (`Draft · awaiting Alexey`, `Approved · queued`, `Scheduled`, `Published`, `Rejected`), and optional `Blocked: <reason>` badge. In **Needs approval**, an occasion link (`<occasion title> · <date>`) sits directly under the header.
2. **Title**: Unit title (`h3`, `--dk-text-lg`, `--dk-weight-semibold`).
3. **Content block**:
   - When `unit.body` is non-empty: full post/email text (`white-space: pre-wrap`, `overflow-wrap: anywhere`, `--dk-text-body`, max measure ~68ch). Never truncated.
   - When `unit.body` is empty/missing: calm muted box (`dk-card--muted`) reading `"No text yet — waiting for copy."`
4. **Comments** (shown when `unit.comments?.length` or `unit.rejection?.note` exists):
   - Compact list of comments with author, Europe/Berlin timestamp (`.dk-mono`), and comment text.
5. **Action bar** (`.dk-cluster`):
   - **Approve** (`.dk-button--primary .dk-button--sm`, owner only when `draft` or `rejected`)
   - **Edit** (`.dk-button--secondary .dk-button--sm`, opens inline `<textarea class="dk-textarea">` + title input + Save/Cancel)
   - **Comment** (`.dk-button--secondary .dk-button--sm`, opens inline `<textarea class="dk-textarea">` + Post comment/Cancel)
   - **Reject** (`.dk-button--secondary .dk-button--sm`, owner only when `draft`/`approved`/`scheduled`, opens inline note input + Confirm reject/Cancel — no `window.prompt`)
   - **Copy to…** (`.dk-button--secondary .dk-button--sm`, opens `.dk-dialog`)
   - External links (`Post`, `Link`, `Task`) at the end.
6. **Collapsed Details (`<details class="promo-unit__details">`)**:
   - Closed by default. Contains internal metadata only: `origin` (`template` / `copy-bank` / `custom` + `origin.ref`), `unit.notes` (inventory notes, source file, template, timing notes), `unit.id` (`.dk-mono`), `occasionKey` (`.dk-mono`), `typefully.draftId` / `typefully.postId` (`.dk-mono`), `blockedBy`, `copiedFrom`, and `updatedAt` / `updatedBy`.

## Dakit Design-Review Checklist Verification

- **No vanity metrics**: Removes the 6-tile `.dk-stat-strip` and the giant top-of-page gap banner list. Leads directly with the actionable queue.
- **Segmented view switcher**: Uses `.dk-tabs` (`role="tablist"`) for `Needs approval` / `By occasion`.
- **Spacing**: Uses only `--dk-space-*` and role aliases (`--dk-gap-control`, `--dk-gap-block`, `--dk-gap-section`, `--dk-pad-panel`).
- **No accent borders**: Uses neutral 1px `--dk-border-default` borders; status uses tinted fills (`--dk-*-bg`) and `.dk-badge--*`.
- **Mobile-first (360×800)**: Cards stack vertically with zero horizontal scroll; all buttons/selects/inputs scale to `>= 44px` touch targets at `<= 820px` via dakit's responsive rules; dialogs become full-screen sheets at `<= 820px`.
- **Data display**: `.dk-mono` for IDs, timings, Typefully draft/post IDs; Europe/Berlin timezone for comment timestamps.

## Backend & CLI Contract

- `PromoComment`: `{ id: string, by: string, at: string, body: string }` stored on `PromoUnit.comments?: PromoComment[]`.
- `POST /api/promotion/units/:id/comments`: `{ body, version? }` -> appends comment, returns `201 { unit, comment }`.
- `GET /api/promotion/comments`: optional `?occasion`, `?unitId` -> returns `{ comments: [...] }` sorted newest-first with unit context (`unitId`, `unitTitle`, `occasionKey`, `channel`, `plannedDate`, `status`, `comment`).
- `PATCH /api/promotion/units/:id`: existing endpoint used by inline Edit (`{ version, body, title? }`).
- CLI:
  - `dataops promotion show <unit-id> [--json]`: displays full `body`, `notes`, `blockedBy`, and `comments`.
  - `dataops promotion comments [--occasion KEY] [--unit ID] [--json]`: lists comments across units.
  - `dataops promotion comment <unit-id> --body TEXT [--json]`: adds a comment.

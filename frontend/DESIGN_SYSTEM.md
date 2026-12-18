# DataOps Design System

DataOps uses the Course Management Platform design system as its primary visual
and interaction reference. That system is based on GitHub Primer: neutral
surfaces, restrained borders, compact row-based content, content-width actions,
clear status language, and predictable responsive behavior.

This document adapts those principles for an internal operations workspace. It
does not copy course-specific templates, branding, or content. The canonical
implementation lives in top-level `frontend/`; the Home screen is the first
reference surface rebuilt with this system.

## Product model

The interface should help an operator answer five questions quickly:

1. What needs attention now?
2. What process should I follow?
3. What context, people, links, and files do I need?
4. What already happened?
5. What can automation prepare for review?

Keep the object model visible in the UI:

- a task says what to do next;
- a process document says how to do it;
- a Template defines repeatable work, a Card is one active instance, and Tasks
  are the checklist items inside that Card;
- an assistant prepares an output for review;
- an artifact is evidence that an output exists.

## Principles

- Prefer content-first pages over decorative dashboards.
- Use rows over columns unless the content is genuinely comparable or tabular.
- Present one dominant operator question per page.
- Keep actions only as wide as their content; do not default to full-width
  buttons.
- Use one clear primary action and make secondary actions visibly quieter.
- Resolve human names before rendering. Do not expose routine object, user,
  workflow, storage, or provider IDs.
- Use familiar operational language. Avoid API names, state codes, and internal
  implementation terminology in normal copy.
- Keep loading, empty, partial failure, validation, conflict, permission,
  not-found, and retry states honest. Never render a false zero or fabricated
  success.
- Preserve dark mode without a reload. JavaScript owns the state; CSS variables
  own the colors.
- Use public-safe synthetic examples in fixtures and evidence. Operational
  documents and private context remain outside this public repository.

## Foundation tokens

Shared roles — every color, font, radius, control size, and shadow — come from
**dakit**, the internal design system shared with dapier, dataqna, and relay.
The portal vendors dakit's generated token file at
`frontend/src/dakit/dakit.css` (refresh it with `scripts/sync_dakit.sh`
after building `../dakit`; commit the generated checksum lock), and styles resolve to `--dk-*`
roles (`--dk-bg-page`, `--dk-text-muted`, `--dk-accent-default`, `--dk-*`
status triplets) directly. Do not hardcode hex values or introduce a second
token vocabulary.

The app stylesheets (the focused files under
`frontend/src/styles/`, concatenated in the order `frontend/index.html` links
them) define only DataOps-local aliases and metrics
dakit does not have yet (layout widths, card alignment). The `attention-*`
aliases map onto dakit semantic roles (`--dk-warning-text`, `--dk-text-faint`)
so the app never references primitive ramps. The table below keeps the old
portal names for reference; each role's values now live in dakit and are
identical in meaning.

### Neutral palette

| Role | dakit token | Light | Dark | Use |
| --- | --- | --- | --- | --- |
| Page canvas | `--dk-bg-page` | `#ffffff` | `#0d1117` | page canvas |
| Surface | `--dk-bg-surface` | `#ffffff` | `#161b22` | cards, panels, rows |
| Muted surface | `--dk-bg-muted` | `#f6f8fa` | `#21262d` | headers, footers, secondary controls, sidebar |
| Hover | `--dk-bg-hover` | `#eef1f4` | `#293038` | row and control hover |
| Normal border | `--dk-border-default` | `#d0d7de` | `#30363d` | normal dividers and containers |
| Strong border | `--dk-border-strong` | `#afb8c1` | `#6e7681` | controls and active boundaries |
| Control hover border | `--dk-border-control-hover` | `#d0d7de` | `#8b949e` | the hover border quiet controls gain |
| Primary text | `--dk-text-primary` | `#24292f` | `#e6edf3` | body copy |
| Heading text | `--dk-text-heading` | `#0f172a` | `#f0f6fc` | headings and important values |
| Muted text | `--dk-text-muted` | `#57606a` | `#9198a1` | metadata and helper copy |
| Faint text | `--dk-text-faint` | `#6e7681` | `#8b949e` | unavailable and disabled content |

### Product and semantic colors

- Course Management Platform blue (`#315f8f`) is the primary action,
  selected-navigation, and conventional link color; its hover is `#244d78`.
- The pale information blue (`#edf5ff`) is used for selected and informational
  backgrounds. It must not be replaced by a product-specific accent on shared
  components.
- Green is reserved for completion and success.
- Amber is reserved for waiting, caution, or follow-up.
- Red is reserved for overdue, destructive, failed, or blocking states.
- Never use color alone. Pair it with text, an icon, position, or accessible
  state.
- Dark mode has no separate portal palette: every value comes from dakit's
  dark theme (vendored `frontend/src/dakit/tokens.css`). Links and selected
  text use `--dk-text-link`; filled primary controls pair
  `--dk-text-on-accent` with `--dk-accent-default` and `--dk-accent-hover` on
  hover; secondary controls use `--dk-bg-muted` and gain a
  `--dk-border-control-hover` hover border; canvas and surfaces are
  `--dk-bg-page` / `--dk-bg-surface` with `--dk-border-default` borders. Do
  not synthesize dark values by inverting the light theme, and do not
  hardcode any of these hex values in styles.

### Type, spacing, and shape

- Use the system sans-serif stack with Inter when available.
- Type follows dakit's four sizes and regular weight by default
  (`dakit/docs/guidelines.md`, Typography): page and record titles are 22px
  (`--dk-text-xl`), section headings 16px (`--dk-text-lg`), body and row
  titles 14px, metadata 12px. Hierarchy comes from size, spacing and ink, not
  from semibold.
- Use a 4px base rhythm. Normal component gaps are 8, 12, 16, or 24px.
- The shared component radius is 6px (`--dk-radius-md`); floating overlay
  panels use `--dk-radius-lg` (10px). A larger radius is reserved for avatars,
  circular controls, or product marks.
- Normal surfaces have no shadow. Shadows indicate overlays, drawers, and
  modals only (`--dk-shadow-overlay`).

## Shell and navigation

The binding shell and consent-page contracts are `dakit/docs/shell.md` and
`dakit/docs/device-login.md` in the shared design-system repository. The
vendored `shell.js` owns collapse, drawer, popover, theme, and keyboard behavior.
Device authorization uses a standalone page outside the workspace shell.

### Desktop

- Use a persistent 240px sidebar, with a working 56px collapsed icon rail and one main page canvas.
- The sidebar shows the product mark, workspace name, search, and a short
  primary navigation list.
- Navigation has seven named groups, in this order: Tasks (`Queue`, `Cards`,
  `Templates`, `Recurring`, `Inbox`), Operations (`Newsletter`, `Calendar`,
  `Podcast`), Sales (`CRM`, `Sales campaigns`, `Email queue`), Finance
  (`Finance`, `Bookkeeping`, `Inventory`), Marketing (`Plans`, `Campaigns`,
  `Content queue`, `Metrics`), Knowledge (`Operating Model`, `Process Docs`)
  and Admin (`Documents`, `Admin`, `Users`). Keep every destination an
  account can open visible; do not add a More menu. The list lives in
  `frontend/src/core/access.js` and `frontend/index.html` mirrors it.
- Accounts are admin or not. Finance, Bookkeeping, Inventory, CRM, Sales
  campaigns, Email queue, Documents, Admin and Users are admin-only: every
  other account does not see them in the sidebar, the rail or the drawer, and a
  group left with nothing to show (Sales, Finance, Admin) is not drawn at all,
  so such an account sees four groups: Tasks, Operations, Marketing and
  Knowledge. Mark such an item, and a group made only of such items, with
  `data-admin-only`. A sidebar count that belongs to an admin-only item is
  requested only for an admin (`onAdminAccess` in `shell/access.js`), never
  while the role is unknown. Until the role
  is known the admin-only destinations stay hidden; the last role the server
  reported is remembered per browser so an admin's sidebar does not jump on
  reload. Opening an admin-only address without the role shows the one
  permission state (`shell/access.js`) and loads nothing; a link into such an
  area from an open surface is plain text for that account (`canOfferPath`).
- Global search precedes navigation in both DOM and visual order. Its persistent
  accessible name and scope hint explain that it searches work and process docs.
- Tasks is an expandable sidebar group for `Queue`, `Cards`, `Templates`,
  `Recurring`, and `Artifacts`. Its child routes appear as indented sidebar
  items only while the group is expanded; do not repeat them as tabs or a
  selector above the page. Artifacts remains in this group until its
  long-term top-level placement is decided.
- The Cards surface uses a compact board of cards. A card shows
  only its title, stage, progress, and summary metadata; never render its task
  list inside the card. Opening a card presents the full card and its tasks
  in a modal overlay (full-screen on mobile) while preserving the board behind
  it and restoring focus to the card when it closes.
- The active board contains `Preparation`, `Announced`, and `After event` only.
  Do not add a `Done` column. Completed Cards move out of the active board and
  remain discoverable through the separate Archive control and view.
- Use icon plus text navigation rows, not icon-only navigation.
- Every meaningful view and inspectable entity state has one canonical URL.
  This includes nested sidebar destinations, archives, filters that define the
  view, and open Card/Task detail. Refresh and browser back/forward must restore
  the same state; do not implement navigable views as component-local toggles.
- The selected row uses one accent-soft background with accent text and icon.
  Never add a left border, inset stripe, colored rail, or other edge accent to
  selected navigation. One selection signal is enough and keeps the navigation
  calm in both themes.
- Status and selection never live on one edge. Cards, plan sessions, queue
  groups, inbox rows, home attention rows, and callouts use the same 1px even
  `--dk-border-default` (or a status triplet's full perimeter). Status is a
  badge, dot, or timing text; selection is `--dk-accent-soft` fill.
- The brand row holds only the brand (and the drawer close button on mobile).
  The sidebar footer holds the account row and collapse toggle. Help and the Dark mode switch belong in
  the account disclosure; Admin and Users are navigation destinations.
- Show the authenticated person with an avatar/initials and name on desktop,
  and the same avatar/initials on mobile. Do not use an anonymous settings gear
  as the account entry point.
- Account scope and actor identity are separate concepts. A `Show work for`
  control may change whose tasks are visible, but it must not imply an identity
  switch. When a teammate's task is open, state both the signed-in actor and
  the teammate who remains assigned.
- The closed account control reflects the selected work owner so the current
  scope stays visible without adding copy to the page heading. The open account
  panel separately and explicitly identifies the authenticated actor.
- Teammate scope rows show names and ownership context, not peer email
  addresses. The signed-in person may see their own email in the account
  summary.
- The global sidebar is navigation-only on every route. Never append a process
  document tree, document filters, pending changes, recent documents, or a
  `New process doc` control below it.
- Process Docs is a separate main-canvas view. Its library, search/filter
  controls, document tree or list, pending state, editor, and creation actions
  belong inside that view—not inside the global sidebar.
- The Process Docs surface header owns its `New process doc` action.
- Top-level routes own and replace the entire main canvas. Clear the previous
  route before rendering the next one; never retain a shared page title, status
  summary, filter strip, quality count, or content fragment across areas.
- The desktop toolbar contains global controls only. Do not show an `All docs /
  Workspace / Current area` breadcrumb or duplicate route title above a
  top-level page. The selected sidebar item and the page's own main heading
  provide context.
- Never put `Save`, `Discard`, or mutation state in the global toolbar. Form and
  editor actions live in the relevant main-canvas form footer, primary first and
  secondary/cancel actions after it.
- Home Settings does not expose Process Docs Git/review tools. Those controls
  remain contextual to the knowledge workspace.
- Collapsing the sidebar keeps every destination and the account avatar
  visible, with a keyboard-operable restore control.

### Mobile

- Use a 48px top bar with navigation, page title, and account.
- The workspace navigation opens as a modal drawer with a scrim, initial focus,
  Escape handling, focus containment, and focus restoration.
- Show one page or detail state at a time. Do not put a desktop split view into
  a narrow viewport.
- Hide global chrome while a full-screen editor or entity detail owns the
  interaction.
- The account avatar in the top bar names the signed-in person on every
  route. The Tasks views learn it from the work model; any other route asks
  once at startup (`ensureAccountIdentity` in `shell/account.js`), so a cold
  link to Calendar or the CRM never shows `?` and "Loading signed-in
  identity".

### Touch

The rule is dakit's (`dakit/docs/guidelines.md`, Touch): **the target is 44px,
the shape is whatever the design made it.**

- A control that is a box (button, select, input, disclosure row) is 44px
  tall. `shell.css` sets that floor for everything in `main` with `:where()`,
  so a surface that has designed a compact row control opts out with an
  ordinary selector.
- A link is never grown: no `min-height`, no block padding. `main` carries
  `.dk-hit-links`, which gives every classless link a centred, invisible
  44px hit area. A link with a class is a designed control: its surface sizes
  it, and a small one (as a small icon button, a bare checkbox or a
  text-like button in a row) carries `.dk-hit` for the same area. A `Deal`
  or `Card` link that turns into a tall bordered box is this rule broken.
- The row is the 44px unit. A list row gets its height from its padding (a
  one-line Card checklist row is 20px of text plus 24px of padding); its
  title button stays as tall as its text, so a one-line row has no empty
  band and rows keep one rhythm.
- Two targets stacked in one row cannot both be 44px tall. The wide one is a
  line; the small one's area is shifted off its neighbour with `--dk-hit-y`
  (the Queue's card line above the task title).
- A size in such a rule is a minimum (`min-width`, `min-height`), never
  `width: 44px`: that squeezes a field or a labelled button into a square.
- Fields are typed at 16px (`--dk-text-lg`) on touch, in `main`, in dialogs
  and in the drawer search, so focusing one never zooms the page on iOS.

### Phone forms of the dense screens

- **Queue toolbar:** two rows. Whose work and the create actions first; the
  two "needs" filters share the second row.
- **Queue row:** the card line with the due date, then the title (three
  lines at most, then an ellipsis) with its materials and owner.
- **Card and Task:** full screen sheets. The head grows with a long title;
  the body is the only scroller.
- **Calendar:** an agenda below 620px. A week is one bordered group: a band
  that names the week, then its five days as rows, the date at the start and
  the entries beside it. Nothing scrolls sideways; the date opens the day.
- **Documents library:** the register folds: the name on its own line, then
  the day, the lifecycle and the file actions.
- **CRM tab bar:** four segments share the row and truncate; every view's
  content comes after the bar.

## Page composition

- Stack page title/description and utility actions. On desktop they may share a
  row only when the actions are short and the title remains dominant.
- Use a readable 760–820px content width for queues and text-heavy work.
- Center a primary framed work list in the available page canvas unless the
  surrounding page has an explicit master/detail layout.
- Prefer a single bordered container with divided rows over multiple nested
  cards.
- Use muted surface backgrounds for container headers and footers.
- Keep supporting metadata next to the object it describes, not in a separate
  dashboard card.

## Home: reference implementation

Home is a scan-first daily queue and the first reference implementation of this
system.

- The page answers “What needs my attention now?”
- Lead with Today, a quiet human calendar date, and a short purpose statement.
  Keep distinct `New task` and `Create card` actions compact and secondary to work.
- Show Overdue, Due today, and Waiting as one compact segmented strip.
- Center one CMP-standard `56rem` (896px) `Needs your attention` container in
  the main canvas, aligned with the daily header and summary strip.
- Initially show six attention rows with a shown/total count and inline expansion.
  Qualify counts when only some sources loaded. Retain expansion for each owner
  during the session so a returning task has a visible focus target. The separate
  `View all tasks` route opens the complete work queue.
- Do not repeat successful summary counts in a READY sentence. Preserve loading,
  empty and failure feedback with useful retry actions.
- A partial work outage has one concise warning naming the unavailable sources
  and one retry action. Keep loaded work visible; omit request paths and duplicate
  runtime diagnostics from the daily work experience.
- Place quiet contextual links after the queue: My Plan chooses upcoming work,
  Inbox triages incoming requests, and Process Docs provides instructions.
- Order once by priority: overdue, follow-up due, due today, missing proof;
  then by applicable date and stable title.
- A desktop row contains marker, task title, resolved workflow, human timing,
  and one action. A mobile row collapses to title, timing, and action.
- Home does not mutate a task immediately. `Open` opens task detail; a
  proof-specific action may say `Add proof` but still opens the exact task.
- Avoid status sentences, duplicated badges, raw IDs, owner IDs, and source
  codes.
- Successful rows remain visible during a partial feed failure. An unavailable
  source does not become zero.

## Lists, tables, and cards

- Default to row lists with dividers.
- Use a subtle bordered container on desktop when it materially improves
  scanning; use edge-to-edge divided rows on mobile when space is tight.
- A list header establishes scope and may contain one small utility action.
- A row should have one primary label, one short metadata line, status when
  needed, and one next action.
- Use tables only for truly tabular comparison. On mobile, convert dense tables
  into labelled cards or rows rather than relying on horizontal scrolling.
- Do not nest cards inside cards for ordinary form or list content.

## Buttons and links

- Primary buttons use the Course Management Platform blue with white text.
- Secondary buttons use the muted surface, neutral border, and primary text.
- Content-width is the default. Use wrapping action rows instead of stretching
  controls full width.
- Default desktop control height is 32–36px (`--dk-size-control-md`, 34px, is
  the shared default); on touch a control that is a box is at least 44px
  (`--dk-size-touch`) and a link keeps its shape inside a 44px hit area (see
  Touch).
- Put the primary action first. Destructive actions must be explicitly labelled
  and visually separated from routine actions.
- Icon-only buttons need a stable icon plus `aria-label` and `title` where
  useful.
- Text links use the shared blue link token. Do not style arbitrary text as a
  link with the product accent.

## Forms

- Use one form language: stacked sections and fields, labels above controls,
  helper text immediately below its control.
- Keep mixed or content-heavy fields one per row. Use two or three columns only
  for short comparable fields.
- Use a single footer action row separated by a top border: primary first,
  then Cancel/back.
- Keep checkbox and radio controls beside their labels with the helper below
  the label.
- Read-only data uses definition/meta rows, not disabled input-shaped boxes.
- Retain submitted values and focus when validation, conflict, or network
  errors occur.

## Status and system states

Use one shared state vocabulary across surfaces:

- **Loading:** stable skeleton or reserved space; no fabricated records.
- **Empty:** explain what is absent and retain the safe next action.
- **Partial:** keep successful content and name the unavailable source or
  capability with a retry path.
- **Validation:** place field-level copy next to the field and focus the first
  invalid control.
- **Conflict:** explain that the record changed, retain input, and offer reload
  or retry.
- **Permission:** explain the allowed role/action without exposing policy
  internals.
- **Not found:** identify the object type, offer retry, and provide a return
  path.
- **Failure:** concise operator copy, no raw stack trace or provider payload.
- **Success:** confirm the durable result; do not rely on a transient color-only
  toast.

Status labels are compact, semantic, and used only when a status changes the
operator's decision. Do not add a pill to every row by default.

## Overlays and detail ownership

- Popover: lightweight global or row action, anchored to its trigger; Escape
  closes and focus returns to the trigger.
- Modal: focused confirmation or task detail that should interrupt the page;
  backdrop, Escape, focus trap, and focus restoration are required. Build it
  as `<dialog class="dk-dialog">` with the vendored `dakit-dialogs.js` loaded
  once per page: clicking the backdrop closes the dialog, and the backdrop is
  `--dk-bg-backdrop` in both themes (a dark scrim, never a theme-inverted
  wash) so the panel stays low-contrast against the page, Trello-style.
- Sheet: persistent comparative detail on desktop; becomes a full-screen page
  on mobile.
- Toast: brief feedback only. Errors requiring a decision remain in the
  relevant surface.
- Do not mix native dialogs, custom overlays, and inline replacement forms for
  the same interaction family.

## Record detail

A screen that shows one record (a deal, a company, a person, a Card) follows
dakit's record detail pattern (`dakit/docs/record-detail.md`) and is built
through `frontend/src/core/record.js`, never with a hand-rolled header.

- **Order:** the way back named after its destination, the record's name, one
  state badge with up to three plain facts, the actions, the next step said
  once with its control, the facts, the sections, then closed disclosures.
- **Container:** a destination with parts of its own is a page (deal, company,
  person); a record opened from a list to be worked and closed is a dialog
  (Card, Task); moving through many in a row is a split pane (queues). An open
  record page owns the canvas: the parent surface's heading and tab bar step
  aside, the page scrolls, and no boxed inner scroller remains.
- **Actions:** one filled button on the first screen. On a record with a next
  step that button is the next step's (`Open task`); Edit is secondary; Delete,
  Archive, Park and similar are More menu items, the destructive one last, and
  the confirming button is `--danger`.
- **Once:** a fact, a count, the next step and a control each appear in one
  place. A new section does not repeat what the head already says.
- **Named links:** no URL or route path as a label.
- **Width:** the reading column stops at the measure; facts take a second
  column only when the record itself is wide enough.

The Card dialog is the reference for a dialog record: head, next step, Tasks,
and the details (About, Guest invitation, Materials, Event, Links, Artifacts)
as disclosures that say what is inside while closed. The deal page is the
reference for a page record.

The Task dialog is the same record one level down: the Card (or sponsor
record) as the context link, one state badge (a second only for Blocked or
Overdue) with due date and assignee, `Mark waiting` as the one secondary
button, and `Skip…` and the rarely used editors (`Add a prerequisite`, `Link a
Card`) in the More menu. The Next band says what still stands between the Task
and done ("Fill in Recording, then upload required file") and carries the one
filled button, `Mark done`; a waiting Task's band says who it waits for with
`Response received`; a done or skipped Task's band is idle with `Reopen` or
`Unskip`. Proof fields sit directly under the band, then the checklist and How
to do it; Setup, Documents, Attachments, Comment, History and Process are
closed rows.

A CRM newsletter (`/sponsors/newsletters/:id`) is a page record like the deal:
the way back to Newsletters, one delivery-health badge with cadence and last
issue, `Edit` as its one action, the issues register, and the counts and
subscription facts in the details column. It has no next step, so no band.

The Inbox is the reference for a record in a split detail pane: the list is
`.dk-split__items` with links that carry `?item=`, the pane head holds the way
back (phones) and the title, and the record below starts at its context line:
one state badge, the saved date, `Mark processed` as the one filled button (a
processed material offers `Reopen`), the content, then Provenance as a closed
row of label/value facts. The pane scrolls; nothing inside it does.

An email in the Email queue (`/email-queue?item=<id>`) is the same pane record
with a next step. The pane head holds the way back ("Emails", phones) and the
subject; the record starts at its context (the basis, then the sales campaign
and the company as links) and one state badge with the send time. The Next
band says the one step and carries the screen's one filled button (`Approve
revision N`, `Release`, `Try again`); `Request changes` or `Hold` is the one
secondary button and `Reject…` is in the More menu. Its confirmation and the
Request changes form take the band's place. The message with its envelope is
the content; `Details` and `History` are closed rows. The message frame is as
tall as its text, so the pane stays the only scroller.

A Template (`/templates?templateId=<id>`) is a pane record too: people move
through several in a row and each has parts of its own, its steps. The pane
head holds the way back ("Templates", phones) and the name; the record starts
at what starts it and where it is authored ("Manual template · Authored in
Git"), a badge only when the reader must know a state (`Edited in DataOps`,
`Draft`, `Review due`, `Retired`), then the step count, live cards and the last
change. `Start card` is the one filled button and `Edit definition` the one
secondary; `Reset to the Git version…` is in the More menu, only when there is
an edit to discard, and confirms with a `--danger` button. The Next band says
how many live cards are behind and carries `Review N cards for updates`; the
review (checkboxes, `Apply`, `Cancel`) happens inside the band, and the JSON
editor takes the band's place with `Save definition` as the one filled button
while it is open. Steps come first, each row opening its own settings as a
label and value list with other steps named, then Live cards as links;
Process documents, Details and Source are closed rows. The workflow file path
appears only in Source, as a machine value with `Copy path`. Loading, not
found and failed states take the record's place and the list stays.

The newsletter issue (`/newsletter/<id>`) is a page record that holds an
editor. The head names the planner as the way back, the kind as context, one
state badge and the send day, time and distance; `Edit issue` is its one
secondary button and `Create card now` a More item. The Next band follows the
email: `Start the draft` (the page's one filled button), "Finish the email: N
things left", `Review email` for the owner, then idle once scheduled, sent or
cancelled. The full email opens from the band and nowhere else. Card, links
and note are a short fact list; each sponsor slot is a row with its own
`Book a sponsor`, `Change` and `Remove`; a sent issue's numbers are a
Performance fact list; the email editor is the Email section and has no filled
button until a block is opened (`Save block`). History and Technical details
are closed rows. Removals ask in a dialog whose confirming button is
`--danger`.

A podcast episode (`/podcast/:id`) is a page record: the way back to Podcast
(the list it was opened from), `Episode · Season N` as context, one status
badge (a second only for Stuck or Late) with the episode code, the date that
decides what to do and the guest. The Next band says the step the status waits
for ("Record the episode") with the Card's progress and carries the one filled
button, `Open Card`; without a Card it is `Create Card`, and a published or
cancelled episode's band is idle. `Edit` is the one secondary button; status
corrections (`Mark recorded`) and `Cancel episode…` are More menu items.
Publication and Notes follow, with the remaining facts in the details column.
The date the head states is not repeated below. Nothing on the page is long
enough to need a closed row.

A plan (`/plans/:planId`) and a goal (`/plans/:planId/goals/:goalRef`) are page
records. A plan goes back to Plans and states itself once: one state badge with
the horizon, the owner and the goal progress. Its next step is the earliest
open Task with `Open task` as the one filled button (`No open task` when there
is none); goals, Cards, campaigns and Tasks follow, the objective and details
sit in the facts column, and Closed tasks, Notes and Sources are closed rows. A
goal goes back to its plan by name, shows its state with the current value and
the target, the trend, and the measurements as a closed row; `Open Metrics` is
its one action, and it has a next step only while its baseline and target are
unset. Neither has a destructive action, so neither has a More menu.

A campaign (`/campaigns/:key`) and a sales campaign (`/sales-campaigns/:id`)
are sibling page records with the same head and order: the way back to their
list, the kind with the Card or the company as the context link, one state
badge (a sales campaign adds `Overdue` as its exception) with the date, and a
Next band that carries the one filled button: `Review N posts` or `Add post`
on a campaign, `Step done, next` or `Round done, next` on a sales campaign
(`Resume` or `Reopen`, unfilled, when it is paused or closed). The contents
follow (Posts; Pipeline and Email drafts), the facts sit in the details
column, and the playbook checklist is a closed row. `Pause campaign` and
`Close campaign` are More menu items; closing confirms with a danger button.

A Content queue post (`/content?post=`) is the same record in a split pane
for a review desk: the pane head holds the way back (phones), the post's name,
"N of M" and the arrows; the record starts at "Post on LinkedIn + X · DTC ·
campaign link", one state badge (`Needs you`, `Rewritten`, `With Mira`,
`Approved`, `Scheduled`, `Published`, `Rejected`; a second only for `N days
late`) with the planned time and its distance from the event. `Request
changes` and `Edit` are the two secondary buttons; the Next band carries the
one filled button, `Approve`, or says what the post waits for. `Reject…` is
last in the More menu and the band asks before it rejects, with a danger
button. The Preview section has the versions and the platform tabs in its
head; Slop score, Corrections and Details are closed rows, and a row that
would open to a single button is a More menu item instead (`Calculate slop
score`, `Add a correction note`). The pane's foot exists only while a form is
open (the Request changes composer, the editor's Save), and the record's own
actions step aside for it. There is no Skip: the Next arrow is that control.

The Documents area holds two sibling dialog records, each opened from its list
and named by a parameter on that list's address: a library document
(`/documents?document=<id>`) and a signing request
(`/documents/signing?request=<id>`). The dialog head carries the document's
name; the record starts at its context (`Certificate · Azav dossier`,
`Signing request · <company>` with the deal, company, person or tuition
agreement as a link). A library document shows `Filed` or `Archived` with the
stored day, lifecycle and size; `Download` is its one filled button, `Preview`
and `Edit` are secondary, `Verify file` and `Archive…` are More items, and an
archived document's Next band carries `Restore`. A signing request shows one
state (`Draft`, `Awaiting signature`, `Link expired`, `Signed`, `Declined`)
with the day and the signed count. Its Next band says who it waits for with
`Send reminder` (`Create new link` for a link handed over outside DataOps), or
offers `Save to library` once signed, when `Download signed copy` is the head's
filled button. Signers are a register (name, role, state, day in mono) before
Details; History is the one closed row and loads when opened. A signing link is
never printed: it comes with a `Copy link` control. Opened from the list the
record loads before the dialog opens; opened by its address the dialog shows
the record skeleton once, then the record, or says that it does not exist or
did not load.

Everything a row of the Bookkeeping table opens is one kind of screen: a page
record, beside its document where it has one. A posted transaction
(`/bookkeeping/transactions/<id>`), a forwarded invoice
(`/bookkeeping/invoices/<id>`) and a statement line that has no transaction
(`/bookkeeping/statement-lines/<month>/<key>`) share the frame in
`surfaces/finance/record-page.js`: the way back named after where the record
was opened from ("Bookkeeping, December 2026", "Inventory", "Forwarded
invoices") which returns there scrolled as it was, the kind as context, the
counterparty as the page's one heading, the state badges, the amount first
among the facts, the Next band with the one step, then the values. A row is a
real link to that address, so it opens in a new tab; a plain click anywhere on
the row opens it in place. No row opens a dialog, and a row of one table never
opens a different kind of screen than its neighbour. An invoice that is
verified becomes a posted transaction: the same page, the same PDF beside it,
with the head saying which state it is in and the forwarded invoice one named
link away.

A posted transaction reads only itself, in one wave: the record with its
evidence, review row and statement context (`GET
/api/bookkeeping/transactions/<id>/record`) beside its suggestions, never the
month's ledger. Its head says `Expense` or `Income`, with the sponsor deal as a
link, then the review state as the one badge (`Pending review`, `Reviewed`,
`Posted` for a row that needs no review, `Voided`); a second badge only names
what the next step is about (`No invoice`, `No category`). The facts are the
EUR amount once in mono, the day the money moved and the account. The first
attached file is the document beside the record (`Open PDF` below 1040px);
further files are named links under Other documents. A transaction without a
file has no pane for one: the record keeps the reading measure. The Next band
says the one step in this order: `Attach the invoice` (the best suggestion's
`Attach` is the filled button, otherwise `Upload PDF`), `Set the category`
(`Go to Category`, with `needed` at the field), `Match it to a statement
line` (the candidate line and `Link line` in the band), `Check it against the
PDF, then mark it reviewed` (`Mark reviewed`), then idle. While another step
leads, `Mark reviewed` is a secondary button in the head; a reviewed row keeps
`Set back to pending review` as the one item of its More menu. What can be
changed is a `.dk-form-grid` (What for, Type, Category) with `Save changes`;
a split payment lists its invoice rows; Details holds only what the head and
the form do not say, with the forwarded invoice the payment was booked from as
a named link. The matched statement line and suggestions beyond an attached
invoice are closed rows. No sentence explains a block.

A statement line is the same page with what a line has: `Statement line` and
its kind as context (`Bank fee`, `Owner withdrawal`), `Recorded` or `Pending
review` with `No receipt` or `Proof needed`, the amount, the day and the
account, and `Open statement` as its one secondary button. A line that waits
for its receipt takes the PDF in the Next band (`Upload PDF`); it is booked
with it and the transaction opens in its place. A line that has its
transaction by now opens that transaction.

In the month table review has its own last column, `Review`, the same on
every kind of row, so its marks form one vertical line and every description
ends at the same place. Most rows are pending or reviewed, so neither state is
a badge: a ring while the row waits (on a posted row the ring is the button
that marks it reviewed, its tick showing on hover and focus), a check once it
is reviewed, an empty cell on a row that needs no review. Words are kept for
the state that has to be read: `Draft` on a forwarded invoice still to verify.
`Set category` sits in the Category select of an expense that has none. The
`Deal` link has one width, and a table with sponsor payments keeps that room
on every row. On a phone the table is a list of two-line rows of one height:
the name and the net amount on the first line, the date and what it was for
on the second, with `Draft`, `No category` or the `Deal` link at that line's
end under the amount. `Deal` is a word there with a 44px wide touch area, not
a boxed button, so it adds no line. A text that does not fit ends in an
ellipsis. The review column is 44px wide and as tall as the row on every row:
the ring, the check, or a dash where no review is needed; a draft shows the
ring with `Draft` in words on its second line. The whole row opens the
record, which holds the type, category, VAT, invoice and account the phone
row leaves out. The Total row says `Total net` with the VAT total under the
amount, since the column heads are not shown. A month that cannot be exported yet states what is left in one
line above its rows, with `Show rows` and one confirmed `Mark N rows
reviewed`; a month that is ready shows no such line.

An invoice belongs to the month it is paid in. A forwarded invoice that
reconciliation recorded as not paid in its month is not in that month's table
or Total. Until it is paid it is listed once, in the closed disclosure
`Invoices not paid yet` at the end of the month being worked on (the current
month, or the month a deferral names while that month is ahead): date,
counterparty, what, the signed amount, the decision (`Not paid in <month>`,
`Deferred to <month>`) and the reviewer's recorded reason on the line below.
A charge and its full refund that both moved no money are listed in neither.

An inventory item (`/inventory?item=<id>`) is a dialog record, read only: the
name as the dialog title, kind and vendor as context, one state badge with the
amount and the purchase date, and the invoice it was bought with as a named
link (its own PDF, or the payment's record page, which returns to Inventory). Only a pending
item has a next step, `Mark received`, the one filled button.

A tuition agreement (`/bookkeeping/tuition/<id>`) is a page record: the way
back to Tuition agreements, the student as context, one status badge (a second
only for Overdue) with the amount and the due date. The Next band says the
step the status waits for ("Send the invoice") and carries the one filled
button (`Mark invoiced`); a settled or cancelled agreement's band is idle.
`Edit` is the one secondary button; status corrections and `Cancel agreement…`
are More menu items, and Cancel asks first. Details, Notes, the Tasks about
the agreement and the signed agreement follow as named links; records kept
from earlier billing are one closed row. The page reads only its agreement
and its Tasks.

A forwarded invoice (`/bookkeeping/invoices/<id>`) is that page while its
values are still checked against the PDF (dakit record detail, rules 32 to 39). It opens alone: no
list of the other invoices and no queue heading around it. The way back names
where it was opened from ("Bookkeeping, December 2026" with the month of the
ledger, or "Forwarded invoices") and returns there, scrolled as it was; a
verified or rejected invoice returns there by itself and the ledger says what
happened. The head holds the kind, the provider, one state badge (a second
for Original needed, Possible duplicate or Not published) and the amount;
while the invoice is edited the form holds its date and number, afterwards
the head does. On a wide screen the PDF takes a sticky column beside the
whole record; below 1040px `Open PDF`, the one secondary button, opens it.
The values are a `.dk-form-grid`: Invoice and Payment first; Tax,
Classification and archive, Publication, What was read from the PDF and
History are closed rows, and a row holding a missing or doubtful value opens.
A missing value says `needed` in its label; a value the reader doubted
carries one line under it in words ("Two readings of the PDF disagree on this
value."); no reader code (`missing:vatRate`) reaches the screen. There is no
box of notes above the form and no explanatory sentence under a section or
the step: a state is a badge or a mark at its field, and what the reader said
about the reading as a whole is listed inside What was read from the PDF. A
possible duplicate is the badge, and the other draft opens from the More menu
by name. The Next band counts what is missing ("3 values still needed") with
a secondary button that focuses the first one; when nothing is missing it
carries the one filled button, `Verify and publish` (`Save, verify and
publish` while edits are unsaved). A failed publication offers `Retry
publication`; a finished invoice opened later offers `Next invoice` as a
link. `Re-read values from the PDF` and `Reject invoice…` are More menu
items, and Reject asks first. A verified invoice shows facts, not disabled
inputs.

All forwarded invoices (`/bookkeeping?view=invoices`, from Bookkeeping's More
menu) are a plain list, the ones to review first; a row opens the invoice's
page. Whether verified invoices can publish is a closed row under the list.

## Accessibility

- Use native headings, lists, buttons, links, forms, tables, and `<time>` before
  adding ARIA.
- Maintain a visible focus indicator with sufficient contrast.
- Keyboard behavior must match pointer behavior, including row actions,
  disclosures, drawers, and overlays.
- Modal interactions trap focus and restore it to the originating control.
- Touch targets are at least 44px on mobile: the target, not necessarily
  the visible shape (see Touch).
- Do not clip zoomed text or require horizontal page scrolling at supported
  viewports.
- Keep semantic machine values, such as `datetime`, when rendering human copy.
- Changed states should have no critical or serious WCAG A/AA findings.

## Redundancy and template tells (banned)

An adversarial review pass (2026-10) found the interface credible but
generic in specific, repeatable ways. These are banned; a code change that
reintroduces one is a defect even when the surface works.

- One empty surface states its emptiness once. Do not restate the same
  absence in a title sub-line, a summary strip, and per-group sentences.
  Groups and columns show a name and a count; the surface's single honest
  state carries the sentence.
- No uppercase absence pill ("EMPTY") over a sentence that already says it.
- No page-level eyebrow kicker above a page title; the sidebar already names
  the destination. Drawer group labels keep the iOS convention.
- One page-title scale (22px, `--dk-text-xl`) on every surface. Two competing
  title scales in one shell is a bug.
- Reference lists, entry rows, and diagnostics render as one bordered
  container with divided rows — not a grid of identical cards, and no
  decorative arrow glyphs. Cards are for repeated items, never for four
  copies of one placeholder.
- Operator copy speaks operator language. No service-health voice
  ("the docs service answered"), no implementation vocabulary ("runtime
  projections", "indexed"), no raw multi-line IDs — shorten a revision to
  its first 8 characters.
- Counts are for non-zero or decision-relevant values. A region that states
  its emptiness does not also print "0 of 0".
- One selection signal per navigation decision: the active leaf row carries
  the accent tint and `aria-current`; a parent row uses its expanded chevron.

## Responsive rules

- Baseline mobile viewport is 390×844; desktop evidence uses 1440×900.
- Reflow at 820px unless a surface demonstrates a more appropriate local
  breakpoint.
- Preserve task order, labels, and actions across viewports.
- Convert master/detail to one-pane navigation on mobile.
- Hide lower-priority metadata before truncating the primary label.
- Avoid fixed widths that cause page overflow. Use `minmax(0, 1fr)`, readable
  maximum widths, and wrapping action rows.
- The page scrolls inside `main`, so a sideways scroll can hide there while
  the document is exactly as wide as the screen. Check `main.scrollWidth`
  as well as the document's; `backend/e2e/phone-layout.spec.js` does, on a
  Pixel 7a (412×915 at 2.625x) and at 360×800.

## Migration rules

- Build and document shared primitives before redesigning another surface.
- Migrate one coherent surface at a time; Home is first.
- During migration, legacy classes may receive minimal structural rules so a
  route remains usable. They are not a second design system.
- New styles must use dakit `--dk-*` tokens rather than hard-coded one-off
  colors, radii, shadows, or control sizes.
- Do not reintroduce the retired frontend, a second router, or a second token
  vocabulary.
- Visual screenshots support review but do not prove routing, focus, state,
  mutation, accessibility, or API behavior. Verify those separately against
  the normal local backend and packaged frontend.

## Sources of truth

- Shared tokens and components (dakit): `../dakit` — `tokens/`,
  `css/`, `docs/`; vendored build output: `frontend/src/dakit/tokens.css`
- DataOps implementation: `frontend/src/styles/` (local roles and rules only)
- DataOps product behavior: `PORTAL_ANALYSIS.md` and `PROJECT_PLAN.md`
- Interaction baseline: GitHub Primer, without GitHub branding

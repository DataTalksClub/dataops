# Content queue

Status: built, 2026-12-03. The clickable mockups Alexey approved are the spec.

The Content queue (`/content`, Marketing sidebar, badge = posts waiting on
Alexey) is only the review desk. The schedule views (Agenda, Month, the
Schedule/Review tabs) are gone: the Campaigns page (`/campaigns`) replaced
them.

## Page

- `dk-page-header`: "Content queue", then "N to review · M going out this
  week" and, on the same line, a campaign filter that autocompletes (type part
  of a name; arrows + Enter pick; Esc or × resets; "No campaign" is an
  option). Owners also get the Sync Typefully button.
- `dk-split`:
  - Left, the queue: ready drafts (copy, no blocker), grouped "Back from Mira,
    check again", "Today and tomorrow", "This week", "Later". Each row shows
    two lines of text, platform marks, date and time, campaign. Units on the
    `other` channel are internal notes and stay out.
  - Right, the post in focus as a record (`promotion-record.js` frames it,
    `promotion-unit-card.js` and `promotion-video.js` fill it). The pane head
    has the post's name, "2 of 31" and ‹ ›. The record starts at its context
    line (what it is, where it goes, the campaign as a link), then one state
    badge with the planned time and lead time ("1 day before the workshop";
    "N days late" as a second badge), Request changes and Edit, and a More
    menu (Move back to review, Show the full post, Calculate slop score, Add
    a correction note, Back to the last post, Reject… last). The Next band
    says what is expected and carries the one filled button, Approve; Reject
    asks there before it rejects. The Preview section has the versions
    `[3][2][1][Diff]` and the logo platform tabs in its head, then the
    platform replica (`promotion-preview.js`) or its in-place editor
    (`promotion-composer.js`) and the character/placeholder note only when
    there is a problem. Slop score, Corrections and Details are closed rows.
  - The pane's foot appears only while a form is open: the Request changes
    composer, or in edit mode Save and approve, Save, Cancel.
- Approve, Request changes, Reject and Save and approve move on to the next
  post with an Undo toast. The request is sent when the toast times out, when
  the next action starts, or when the page is hidden.
- Keys (in tooltips only): A, R, E, X, J/K, 1/2, D, Z, Esc.
- Phone: one pane at a time with "‹ Queue (N)", the same record in one
  column, an open form's bar fixed to the bottom of the screen, the diff as
  stacked pairs.

## Versions

`unit.versions` (`{n, kind, at, by, body, note?, from?}`, oldest first); an
empty array is one v1 holding the current body. Diff compares the shown
version with the one before it, side by side with paragraphs aligned and
word-level marks (`promotion-diff.js`). Restore posts
`POST /api/promotion/units/{id}/restore {n, version}`.

## URL state

- `/content?post=<unitId>` opens that post, whatever its status.
- `/content?campaign=<occasionKey>` (or `none`) filters the queue.
- Only the exact `/content` path is the page; `/content/<path>` stays the
  knowledge files route.

---
title: "Newsletter email: built in DataOps, sent through Relay"
summary: "How a newsletter issue's email is drafted, rendered, approved and handed to Relay; the API contract, guards, Relay transport contract and what was retired."
doc_type: reference
tags: [newsletter, relay, api]
systems: [dataops, relay]
related_docs: []
---

# Newsletter email: built in DataOps, sent through Relay

## Summary

DataOps owns each issue's email: the content blocks, the subject and preview
text, the rendering and the review. Relay is transport only: once the owner
approves the exact rendered revision in DataOps, DataOps hands that frozen
payload (subject, preview text, HTML, plain text) to Relay's existing client
campaign API, which sends a test to both fixed test destinations; once the owner
confirms that test arrived, the same payload is scheduled. Nothing is imported or pulled
from Relay, and no block is ever written to Relay.

## Content

### Flow

1. **Start**: on the issue page (`/newsletter/<issue-id>`) "Start the draft",
   or `dataops newsletter draft <issue> --create`. A weekly draft starts with
   one intro block whose label is the issue number and date; a stand-alone
   draft starts with no block. No Relay call. Slots that already have a
   sponsor document get their sponsor block at once.
2. **Build**: the left pane holds subject and inbox preview text, the ordered
   block list (each block opens into its form; arrows reorder) and "Add block"
   with a block-type picker. Incomplete blocks may be saved; bad URLs, unknown
   fields and over-long values are refused. Every change is one revision.
   Saving a weekly subject that does not end with ` | DataTalks.Club Weekly`
   appends it automatically, exactly once; a stand-alone subject is kept as
   written.
3. **Preview**: the right pane shows the whole email, re-rendered by DataOps
   from the unsaved form state as you type (`POST /draft/preview`, writes
   nothing). "View full email" opens `/newsletter-issues/<id>/preview`: the
   exact email at desktop and phone width with what still blocks approval.
4. **Approve** (owner): "Approve this version" on the full-email page, or
   `dataops newsletter approve <issue> --version N --hash <sha256>` with the
   values `render` printed. The approval names the draft version and the
   sha256 of the rendered payload; the payload is frozen in its own item.
5. **Edit after approval**: any content change (block, subject, preview text,
   a sponsor-doc save) withdraws the approval and the test receipt and records
   that in the history.
6. **Test send** (owner, approval current): "Send test to me" (or
   `dataops newsletter test-send <issue>`). The frozen payload becomes a Relay
   draft campaign and Relay sends it to both fixed test destinations
   (`alexey@datatalks.club` and `dev+orin@dtcdev.click`), fixed on the server; a request naming any other
   address is refused (`400 test_recipient_not_owner`).
7. **Test receipt** (owner): when the test arrived and looks right, "I received
   the test — it looks right" (or `dataops newsletter test-receipt <issue>
   --test <request-id> --version N --hash <sha256>`) records the receipt for
   that exact approved version and payload hash. A provider-accepted send is
   not a receipt.
8. **Schedule** (owner, approval and receipt current): one Schedule button,
   labelled with its time: 10:00 Europe/Berlin on the issue's publication date,
   or on the next Monday when that has passed (at least a minute ahead,
   DST-correct). "Change time" adjusts the date and time (Berlin) in place.
   The frozen payload is saved with `scheduled_at` and queued; DataOps shows
   the time and status Relay confirmed. Relay's own scheduling options are not
   reproduced here and stay untouched for other workflows.
9. **Edit a scheduled email**: saving any change (block, subject, preview text,
   a sponsor-doc save) is one action that first cancels the Relay campaign and
   reads it back to verify the cancel, then saves the change, withdraws the
   approval and test receipt, and leaves the email a draft (`delivery.state
   cancelled`). Only an explicit `cancelled` status read back from Relay
   counts. If Relay cannot be reached, times out, answers 403, has no campaign
   under that key (404), refuses the cancel, or has started sending, the edit
   fails (`unschedule_failed`) and neither the content nor the schedule
   changes. While a schedule request is still in flight the edit
   waits (`409 schedule_in_progress`). "Cancel schedule" cancels without an
   edit. The next schedule is a new campaign.

### Send gates (Weekly #305)

Weekly #305 (Monday 30 November 2026) never went out: it sat in `review`
with the owner-only steps undone and nobody escalated until the send day.
These gates fail loudly instead of silently hanging:

- **Friday check**: the daily run verifies the next Monday issue is
  scheduled in Relay. If not, an urgent Task (dated Friday, milestone) goes
  to Orin plus an email to Orin. `GET
  /api/newsletter-issues/send-gates` / `dataops newsletter send-gates`
  shows the same state any time.
- **Sunday 18:00 Europe/Berlin hard gate**: when the Monday issue is not
  approved, its test not received, or its campaign not scheduled, Alexey
  gets ONE dedicated email with the status checklist, the subject and
  preview, the one-click review link
  (`/newsletter-issues/<id>/preview`, sign in personally) and the exact
  approve command — not a line in a task list. The tracking Task goes to
  Orin. A Sunday-evening EventBridge tick fires it (hourly Sunday 15:00–19:00
  UTC, triggers once at 18:00 Berlin); Friday and Monday ride the daily
  06:00 UTC run.
- **Monday morning alarm**: when today's issue is still not scheduled,
  Alexey gets the alarm email (Cc Orin) plus the tracking Task.
- **Stale-date lint**: dates on or before the send day and urgency words
  such as `today`, `tonight` and `this evening` are flagged in draft copy,
  including the subject and inbox preview. An Upcoming Events row in the
  generated format can list an event on send day if its Berlin start time is
  strictly after the send. Approval uses the issue's planned Berlin time
  (10:00 when unset), the preview and send gates use Relay's time for an
  existing schedule, and scheduling checks the date and time requested.
  The issue's identity label and explicit dates introducing a `Released` or
  `Recorded` recap line in a recording or podcast block's metadata or body
  are exempt. These labels tell readers when the recording was made or
  published. The lint still checks the surrounding prose, including standalone
  dates such as `On December 1, …`.
- **Burning first**: the daily DataOps task check lists today's burning
  items first — a same-day send not scheduled, or an overdue unscheduled
  send — before the bulk queue. Gate Tasks are dated today and carry the
  `newsletter-send-gate` tag, and the send-gates endpoint returns the
  `burning` list up front for the check to read.
- **Relay failures escalate the same day**: a Relay auth/transport failure
  on test-send or schedule creates an urgent Task for Orin and emails Orin
  (Cc Alexey) that day — never parked as HOLD.
- **Only Alexey's personal login queues**: test-send, test receipt and
  schedule stay owner-only (signed in personally, never a scoped API token:
  `403 newsletter_owner_required`), and queueing confirms under his
  personal Relay login, never an API token. DataOps automation never
  schedules on its own; it only alerts.
- **Approve link**: the escalation emails link straight to the issue's
  review page, so approval is one click after sign-in. A bearer magic link
  was considered and rejected: it would bypass `newsletter_owner_required`.

### Sponsor content

A sponsor slot with a sponsor document takes its sponsor block from the doc:
every doc save stages the block into the DataOps draft and, for the primary
slot, the doc's subject line and preview text (a weekly issue appends the
` | DataTalks.Club Weekly` suffix; a stand-alone issue keeps the subject as
written). Staging is local only: no Relay call, no invoice, deal or outreach.
The one exception is a scheduled issue: a staff doc save that changes the
doc first unschedules every linked scheduled draft (step 9); if Relay cannot
confirm, the doc is not saved. A sponsor's own save of a doc whose issue is
scheduled is refused (`409 newsletter_scheduled`).
The block is read-only in the editor and links to its doc.

A stand-alone sponsor doc's early CTA (`earlyCtaText`/`earlyCtaUrl`) is a
second button: the card reads opening, early button, main body, bullets,
closing, closing button, in the HTML and the plain text alike. The closing
CTA stays the card's last button and the image's link. A doc without an early
CTA, and every weekly sponsor doc, is one text block with one button.

The linked sponsor document is the only way to change a sponsor block's copy.
Sponsor blocks are not in the "Add block" picker and cannot be edited in the
draft (`409 sponsor_block_doc_only` / `sponsor_block_readonly`). An own
DataTalks.Club promo (a course, a Zoomcamp) gets its own internal sponsor doc
too: book the slot for DataTalks.Club (which skips the invoice and
sponsor-email Tasks, `dataops newsletter sync-tasks`) and create the doc from
the issue page; no sponsor email is prepared for an own slot. A sponsor block
left without a doc (archived hand-made blocks, or a main block whose doc was
removed) stays readable and deletable but blocks approval.

Readiness (`422 draft_incomplete` at approval; draft saves stay possible and
list the same problems):

- every sponsor block comes from a linked sponsor doc, and a booked slot has one;
- a weekly subject ends with the ` | DataTalks.Club Weekly` suffix (saving the
  subject adds it automatically; approve, test-send and schedule refuse a
  weekly draft without it);
- the subject is at most 65 characters, not counting the
  ` | DataTalks.Club Weekly` suffix, and the preview text at most 140;
- a sponsor block's title is at most 12 words;
- an own DataTalks.Club promo has bullet points, a closing sentence and `utm_`
  tracking parameters in its button link.

A newsletter sponsor doc marked Submitted / Ready enforces the same subject,
preview text and title limits (`422` with per-field messages); drafts may
exceed them.

The sponsor doc page shows the sponsor block as recipients see it: the
button's link carries the URL (with its tracking) and is not repeated as text,
empty fields render nothing, and the subject and preview text are edited on the
left and shown in the whole-email preview. The X post is one card per tweet
(stored as the `---`-joined thread). Staff get a compact strip (Copy share
link, Open Card, and a More menu with the sponsor email, send, rotate code and
Copy Markdown); the share URL and access code are never displayed, and a
newsletter sponsor doc shows no Markdown dump.

### Rendering

`backend/src/newsletter/emailRender.ts` is a TypeScript port of Relay's block
renderer (`mailing/services/newsletter_layout.py`, `render_issue`,
`render_block_text`) filling the same #302 Mailchimp shell
(`emailSkeleton.ts`, copied from Relay at 394fd42). The test
`backend/tests/newsletter-email-render.test.ts` proves the port renders issue
#302's blocks and the whole document byte for byte like Relay did. Markdown
fields escape raw HTML and keep only http(s)/mailto links; the `html` block
inserts its HTML as is. The footer keeps Mailchimp's `list-manage.com`
preferences/unsubscribe links with `[UNIQID]`, which Relay's campaign send
rewrites to each recipient's Relay unsubscribe page.

"View this email in your browser" links to
`<portal>/api/newsletter-view/<token>`, a public, script-free page that serves
the frozen payload Relay was asked to send (per-recipient links disabled), and
only while it is scheduled or sent.

Use `dataops newsletter permissions --json` for a read-only check of the signed-in identity, all owner permissions and the fixed test recipients. It calls `GET /api/newsletter-issues/permissions` without loading or changing an issue or contacting Relay.

### API contract

All routes are under `/api/newsletter-issues/<issue>/draft` and need a DataOps
identity (`work-read` for reads, `work-write` for writes; API tokens need
`newsletter:write`). "Owner" means either admin account, `alexey@datatalks.club` or `orin@datatalks.club`,
signed in personally (browser session or the CLI's personal login), never a
scoped API token; others get `403 newsletter_owner_required`.

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/draft` | `{}` | 201 `{draft, sponsorStaging}`; 409 `draft_exists` |
| GET | `/draft` | | `{draft}`; 404 `draft_missing` |
| PUT | `/draft` | `{version, subject?, previewText?}` | `{changed, draft}`; a weekly subject saved without the ` | DataTalks.Club Weekly` suffix gets it appended exactly once; 409 `draft_version_conflict` |
| GET | `/draft/render[?mode=editor]` | | `{render: {subject, previewText, html, text, payloadHash, draftVersion, problems}, approval}` |
| POST | `/draft/preview` | `{subject?, previewText?, blocks?: [{id, type, data}]}` | `{preview: {subject, previewText, html, text}}`; no write |
| GET | `/draft/types` | | `{types: [{type, label, addable, fields}]}` (sponsor types: `addable: false`) |
| POST | `/draft/blocks` | `{type, data?, position?}` | 201 `{block, draft}` |
| PUT | `/draft/blocks/<id>` | `{version, data}` | `{changed, draft}`; 409 `block_version_conflict`, `sponsor_block_readonly`, `schedule_in_progress`; 409/502 `unschedule_failed` (scheduled draft, Relay did not confirm the cancel) |
| POST | `/draft/blocks/<id>/move` | `{direction: up\|down}` or `{to}` | `{draft}` |
| DELETE | `/draft/blocks/<id>` | | `{deleted, draft}` |
| GET | `/draft/revisions[?block=<id>]` | | `{revisions}` (block edits, approvals, withdrawals, test sends, test receipts, schedules, cancels) |
| POST | `/draft/sponsor-sync` | `{slot, dryRun?}` | stage the slot's sponsor doc now (local only) |
| POST | `/draft/approve` | `{version, payloadHash, note?}` | owner; 409 `draft_changed`, 422 `draft_incomplete` (includes a missing weekly subject suffix or stale dates) |
| POST | `/draft/test-send` | `{requestId}` | owner, approval current; a weekly approved payload without the suffix is refused (422 `subject_suffix_missing`); sends to both fixed test destinations only (`emails` outside those two addresses: 400 `test_recipient_not_owner`); `{testSend: {requestId, ...}, draft}`; a replayed `requestId` returns the first result; a Relay failure also escalates to Orin (Cc Alexey) the same day |
| POST | `/draft/test-receipt` | `{version (approval.draftVersion), payloadHash, testRequestId}` | owner; needs a provider-accepted test of that approval to the owner; a weekly draft without the suffix is refused (422 `subject_suffix_missing`); `{testReceipt, draft}`; 409 `test_send_required`, `draft_changed`, `approval_required` |
| POST | `/draft/schedule` | `{scheduledAt (ISO with offset, 15 min to 60 days ahead), payloadHash, version, requestId}` | owner, approval and test receipt current (409 `test_receipt_required`), stale-date lint re-checked (422 `stale_dates`); a weekly approved payload without the suffix is refused (422 `subject_suffix_missing`); a Relay failure also escalates to Orin (Cc Alexey) the same day; `{delivery, adopted, replayed, draft}` |
| POST | `/draft/cancel` | `{}` | owner; `{delivery, draft}`; 409 `relay_campaign_missing` when Relay answers 404 (not proof nothing is pending; the delivery is kept) |
| GET | `/draft/delivery[?refresh=1]` | | stored delivery; `refresh=1` (owner) reads Relay |

`draft` carries `subject`, `previewText`, `version`, `locked` (Relay holds the
email scheduled; edits still save, unscheduling first), `blocks` (each with
`fields`, `problems`, `readOnly`, `canMove`, `canDelete`, `sponsorDocUrl`),
`problems`, `payloadHash`, `approval: {state: none|current|stale, approvedBy,
approvedByName, approvedAt, draftVersion, payloadHash, note}`, `testReceipt:
{state: none|current|stale, approvedVersion, payloadHash, testRequestId,
recipient, receivedAt, receivedByName}`, `lastTest: {requestId, payloadHash,
approvedVersion, status, at}`, `testRecipients`, `delivery`, `relayAudience`,
`webViewUrl`, `canApprove`. Every content-changing route (block add, edit, move,
delete, subject PUT) of a scheduled draft unschedules it first (step 9).

`POST /api/newsletter-issues/<issue>/images` (multipart) still hosts an image
publicly for a block's image field.

`GET /api/newsletter-issues/send-gates[?today=YYYY-MM-DD]` (read-only)
returns every near-term issue's gate state (`approved`, `testReceived`,
`scheduled`, `sent`, `ready`, `missing`, `stale`) plus the `burning` list —
same-day or overdue unsecured sends, oldest first — for the daily DataOps
task check to list first. `dataops newsletter send-gates [--today D]`
prints the same.

### Relay transport contract

Only Relay's documented client campaign API is used, with the
`dtc-newsletter` client key (`relay-production.dtc-newsletter-api-key`) and
audience `dtc` (`RELAY_NEWSLETTER_AUDIENCE` overrides it):

| Call | When | Body |
| --- | --- | --- |
| `GET /api/campaigns/<key>?client&audience` | before every write | |
| `PUT /api/campaigns/<key>` | test send, schedule | `{client, audience, subject, preview_text, html_body, text_body, scheduled_at?, metadata: {source_system: "dataops-newsletter", dataops_issue_id, dataops_payload_sha256, dataops_draft_version}}` |
| `POST /api/campaigns/<key>/test-send` | test send | `{client, audience, emails: [alexey@datatalks.club, dev+orin@dtcdev.click]}` |
| `POST /api/campaigns/<key>/queue` | schedule | `{client, audience}`; must answer `scheduled: true` |
| `POST /api/campaigns/<key>/cancel` | cancel, and edit of a scheduled draft (then `GET` to verify) | `{client, audience}` |

The campaign key is `dataops-newsletter-<number>-<issue-id prefix>`, with
`-r<n>` after a cancelled schedule. Guards:

- Nothing reaches Relay before a current owner approval; every call re-renders
  the draft, checks the approval hash, and re-verifies the frozen payload.
- Test sends go only to both fixed test destinations; nothing is queued before the
  owner recorded a receipt for that exact approved version and payload hash.
- An edit of a scheduled draft never claims success unless Relay confirmed the
  cancel on a read-back (status `cancelled`; a 404 is unconfirmed, because the
  campaign may sit under another scope or be hidden from the credential). If two edits race, Relay is cancelled once, one edit
  is saved, the other gets `409 draft_version_conflict`, and the cancellation
  is recorded either way, so DataOps never shows a schedule Relay dropped.
- Relay must store exactly the approved HTML and time before it is queued.
- Scheduling first locks the draft with an optimistic write (`scheduling`), so
  concurrent requests cannot schedule twice; a lock left by a request that
  died is retryable or cancellable after 5 minutes.
- A test send holds a short lock on the draft; a schedule waits for it, so a
  test send can never rewrite the campaign between its scheduled save and the
  queue. Right before queueing, the campaign is read back and must still be a
  draft with the approved HTML and time.
- When a call fails, Relay is asked what it holds before anything is unlocked:
  a campaign holding the approved payload is recorded as scheduled (at Relay's
  actual time); if Relay cannot be reached the draft stays locked in
  `scheduling` until `delivery --refresh` (or the 5-minute stuck window) settles
  it. A retry adopts a campaign that already holds the same payload instead of
  writing or queueing again; a campaign cancelled in Relay directly moves on to
  the next key.
- An issue whose email Relay holds can be neither deleted nor cancelled in
  DataOps until the schedule is cancelled.
- Test sends are recorded under their `requestId`; a replay never sends again.
  The receipt is kept on the draft and the test record.
- Any time at least a minute ahead can be scheduled, including a near-immediate
  send. Relay has no minimum lead of its own; it sends a campaign whose time
  has already passed at once, so DataOps refuses less than a minute and
  re-reads the saved time right before queueing, queueing nothing when it is
  under 15 seconds away.

**Dependency**: Relay's CloudFront WAF blocks request bodies over 8 KB unless
the request carries its trusted label. The full email HTML is larger, and the
Lambda has no fixed egress IP, so `/api/campaigns/` must be exempt for Bearer
requests like `/api/admin|client|agent/`:
DataTalksClub/aws-infra#182 (`main/edge-live`, needs a credentialed
plan/apply). Until it is applied, test sends and schedules fail loudly with a
bare 403 and nothing is recorded as sent.

### Sponsor test copy

When a booked sponsor asks to see the email before it goes out, an owner
sends them a test copy of the approved email from DataOps. Nobody converts
or forwards it by hand in Gmail.

**Transport.** The internal test cannot reach a sponsor. Relay's campaign
`test-send` accepts only its own fixed tester allowlist (owner mailboxes,
`dev+…@dtcdev.click`, SES simulator), and DataOps does not widen its own
`TEST_RECIPIENTS` either. A Relay recipient-list campaign would enrol the
sponsor as a Relay contact, which touches audience data. So the sponsor
copy goes out through DataOps' existing sponsor mail channel instead: Orin's
mailbox (`orin@datatalks.club`) through the Gmail API, with the token brokered
by Dapier (`sponsorDocs/emailDelivery.ts` `deliverRenderedEmail`, the same
path that sends `email-sponsor` and the performance report). Relay is not
called at all.

**Recipients.** Recipients are fixed by the server, never taken from the
request. To: the slot's recorded sponsor route (`slot.route.to`), which is
the address that the booking's `email-sponsor` send reached from Orin. Cc:
exactly `alexey@datatalks.club`. There are no other Cc or Bcc recipients.
The email is a new message with subject `[TEST] <approved subject>`, not a
reply in the booking thread: Gmail adds a message to a thread only when its
subject matches the thread's, and the `[TEST]` subject is what tells the
sponsor this is a preview.

The route belongs to the booking it was recorded for. An issue write keeps a
slot's route only while the slot stays booked for the same sponsor and
company (`organizationId`); re-booking it, through the slot endpoint or a
plain issue update, drops the route until the new booking's `email-sponsor`
send records one. The request must name the sponsor and recipient the owner
confirmed on screen. A different booked sponsor is refused
(`409 sponsor_changed`), and so is a changed route address
(`409 sponsor_recipient_changed`). A slot without a booked sponsor,
without a route, with a route that was not sent from Orin, or booked for
DataTalks.Club itself is refused before anything is sent.

**Content.** The content is the current approval's frozen payload,
re-verified byte for byte against its hash. The request must name the
`version` and `payloadHash` on screen (`409 draft_changed` otherwise). The
only change is the public web view's: the per-recipient Mailchimp
preferences and unsubscribe links are disabled, in the HTML (`href="#"`)
and in the text part. The record stores the sha256 of the HTML actually sent.

**What it does not touch.** The draft item (no version bump, no lock), the
approval, `lastTest`, `testReceipt`, `delivery`, the Relay campaign, its
schedule and the audience all stay as they are. A sponsor test works whether
or not the email is scheduled. It never counts as the owner's internal test:
the receipt reads only `TEST#` records.

**Outcomes.** Each request is recorded once under its `requestId`
(`NL_DELIVERY#<issue>/SPONSOR_TEST#<requestId>`), and a replay returns that
record without sending again. One sponsor test per slot runs at a time (a
2-minute lock item, `SPONSOR_TEST_LOCK#<slot>`). The record ends in one of
three states:

- `sent`: Gmail accepted it and returned a message id.
- `failed`: refused before or by Gmail with a 4xx; nothing was sent.
- `unknown`: Gmail could not be reached, answered 5xx, or returned no message
  id. The email may have gone out. DataOps never retries this on its own.
  Check Orin's Sent folder before sending another test under a new request id.

Each attempt also adds a draft revision (`origin: sponsor-test`).

**API.**

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/draft/sponsor-test?slot=primary\|secondary` | | read-only: `{sponsorTest: {slot, sponsor, ready, reason?, recipient, cc, sender, threadRef, approvedVersion, payloadHash}, sponsorTests: [records]}` |
| POST | `/draft/sponsor-test` | `{slot, recipient, version, payloadHash, requestId}` | owner; `200 {sponsorTest: record, draft}` when sent or replayed; `502 sponsor_test_failed` or `504 sponsor_test_unknown` with `error` and the record |

CLI: `dataops newsletter sponsor-test <issue> --slot primary|secondary
[--version N --hash <sha256> --to <confirmed address> --yes]`. Without
`--yes` it only prints who would receive it, and nothing is sent.

**Proof recipient.** When the sponsor's production contact is not the address
`email-sponsor` used (or the slot has no recorded route), the sponsor asks
Orin for the proof themselves. The owner records that request:
`dataops newsletter sponsor-test-recipient <issue> --slot primary|secondary
--message <Gmail message id>`; without `--yes` it is a dry run. The address is
never typed: it is the sender of that message in Orin's mailbox, which must
be addressed to Orin, come from a live Contact of the slot's booked
organization, and sit in the booking thread when the slot has a route. The
slot's route is not edited; the proof is a separate record bound to the
current sponsor, organization and route, so rebooking retires it, and
`sponsor-test` then goes to that address (still Cc Alexey, still
confirmed with `--to`). Owner only, `POST /draft/sponsor-test/recipient`
`{slot, messageId, dryRun?}`; recording sends nothing and adds a draft
revision.

**UI plan (small action, design-review contract).** On the preview page's
Review panel, below the internal test and schedule steps, add a "Sponsor test
copy" step for each booked slot. It shows to owners only, and only while the
approval is current. Acceptance contract:

- One secondary button per booked slot, labelled "Send test to <sponsor>".
  It never looks like the primary action of the panel (Approve, Send test to
  me, Schedule).
- Above the button, a hint shows exactly who gets it: To the route address,
  Cc Alexey, from Orin. When the slot is not ready, the button is absent and
  the reason is shown instead (no route yet, own course).
- Clicking asks for confirmation naming the address and the approved version.
  On success the status line names the recipient and the Gmail message. A
  failure or unknown outcome shows the server's message in the danger tone,
  and the unknown outcome says to check Orin's Sent folder.
- Sponsor tests already sent for this approval are listed with time, state
  and recipient. The list is read-only.
- It reuses `dk-*` components and the existing step layout. At 375 px the
  step does not overflow, the button is at least 44 px tall, and the focus
  ring is visible.

**QA plan.**

- Backend tests (local DynamoDB, fake Gmail and Dapier, fake Relay) check:
  the recipient scoping (To = route, Cc = owner only, request recipients
  ignored, a changed route refused); the version and hash gates; idempotent
  replay; the lock; the `failed` and `unknown` mapping; zero Relay calls; the
  draft item, receipt, `lastTest`, delivery and Relay campaign unchanged
  before and after, also on a scheduled draft; non-owner 403; the read-only
  GET.
- A frontend unit test for the step. A CLI unit test for `sponsor-test`.
- Rendered screenshots of the step at desktop and 375 px width with synthetic
  data, reviewed by an independent reviewer (ACCEPT or REVISE).
- Live: after the regular CI/CD deploy, only read-only checks (GET
  `/draft/sponsor-test`, the CLI dry run without `--yes`). A real sponsor is
  never sent a test as part of verification.

### Storage

In the artifacts table: the draft `NL_BLOCKS#<issue>/SET` (one item,
optimistic `version`; holds `approval`, `testReceipt`, `lastTest`,
`delivery`), revisions `NL_BLOCK_REV#<issue>/REV#nnnnnnnn`, frozen payloads
`NL_PAYLOAD#<issue>/HASH#<sha256>`, test-send records
`NL_DELIVERY#<issue>/TEST#<requestId>` (with `receivedAt` once confirmed),
sponsor test copies `NL_DELIVERY#<issue>/SPONSOR_TEST#<requestId>` and their
per-slot lock `NL_DELIVERY#<issue>/SPONSOR_TEST_LOCK#<slot>`, web views
`NL_WEBVIEW#<token>/VIEW`.

### Retired, and what happened to the data

- The Markdown package (issue/sources/brief editor, its tabs and the
  code-gated preview), the Relay final render, `Import blocks from Relay`,
  `Check/Sync with Relay` and the three-way block sync are removed from the
  backend, the UI and the CLI (`markdown`, `final-render`, `relay-sync`,
  `blocks --import`, `blocks-sync`, `block-edit`), as is
  `scripts/newsletter_to_relay.py`.
- Nothing was deleted from storage. Issues keep `markdown`, `finalRender` and
  the preview-code fields (returned read-only, secrets stripped); Mailchimp
  metrics still read archived `issue.md` frontmatter for older issues.
- Drafts first built by the Relay import stay readable and editable: their
  archived Relay attributes (`relay`, `relayIssue`, per-block `relayBlockId`
  and `base`, `deleted`, `orderBase`, `lastSync`) are preserved on every write
  and never read, except that an archived draft starts from its Relay subject
  and preview text until they are saved.
- The stand-alone Card's "Markdown" step now closes when the owner approves the
  draft.

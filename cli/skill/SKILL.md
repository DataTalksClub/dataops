---
name: dataops
description: Work in the DataTalks.Club DataOps portal from the command line - find the process docs (SOPs, references) for a task, search and read the knowledge base, list and complete Tasks with proof, create Cards from Templates, plan newsletter issues, and plan podcast episodes. Use when given an operations task, a DataOps Task or Card id, or a question about how an operations process works.
---

# DataOps CLI for agents

`dataops` is a client for the same API the DataOps web portal uses. Anything an
operator does in the web, you can do here, as the user your credential belongs
to, with the same permission checks and the same history attribution.

Run `dataops agent-guide` to print this guide, `dataops --help` for every command
family, and `dataops <family> --help` for flags and examples.

## Personal data export and erasure

Open the restricted Task with `dataops tasks show TASK_ID`. Read its SOP or
look up `dataops kb show sop.internal-admin.privacy.process-personal-data-erasure`.
Verify the requester and the exact approved scope before applying any changes.

Run `dataops erasure --help` for the case commands. Use `discover` and
`export` to identify records and prepare the recipient's copy before `erase`.
Review the case with `status` and `receipt`. If a source is blocked or
uncovered, record it as unresolved on the Task. The [privacy CLI reference](../../docs/privacy-cli.md)
lists source coverage. Rehearse without real data with
`dataops erasure synthetic-check --synthetic --retention-seconds 60`.

Apply consent and suppression decisions per case. Escalate a suppression-only
record that the scoped Relay erasure command skips through the Relay operator
path. Record the exact contact and verify the resulting state. When the owner
handles the reply, record the handoff and leave sending to them. Otherwise
obtain approval for the exact wording and verify the original thread and
recipient before authorizing a send.

## Setup

Interactive machines sign in with the device flow, and a person approves the code
in the browser. A headless Hub session on Hetzner uses an admin-issued scoped
agent token, so the Hub session itself needs no browser.

```bash
# Headless Hub sessions on Hetzner (no browser; token is written directly to
# ~/.config/agent-hub/shared/dataops/credentials.json with owner-only
# permissions; the bearer value is never printed):
dataops tokens create \
  --label "hub-sessions@hetzner" \
  --scope kb:write,templates:write,cards:write,newsletter:write
dataops whoami                           # confirm user, agent label, and granted scopes
dataops tokens list                      # admin: inspect active token metadata
dataops tokens revoke <token-id>         # admin: revoke a token immediately

# Interactive machines with a browser:
dataops login --label "<agent>@<host>"   # prints a code; a human approves it in the browser
dataops whoami                           # confirm identity and role before writing
```

Finance, bookkeeping, inventory, invoices, the CRM and sponsors, sales
campaigns, the email queue (`email-queue`, `erasure draft`,
`erasure mail-status`), the document library and e-signing, user
administration, tokens,
secrets and company settings are for `admin` accounts only. A signed-in
non-admin does not see those commands in `--help`, and running one exits 3 with
`<Area> is available to admin accounts only` (`code: admin_only_area` under
`--json`). After a role change run `dataops whoami` to refresh the cached role.

- `dataops tokens create` uses the host operator's DataOps credential directory
  as the admin identity. Set `--admin-config-dir` when the admin profile is in
  another directory. The agent credential goes to the Hub shared directory by
  default; `--config-dir` changes that destination.
- Token creation requires an admin. The credential is stored outside repos in
  `credentials.json` (directory mode `0700`, file mode `0600`), including when
  `--json` is used. `dataops whoami` shows the token label and scopes, never the
  bearer value. Tokens expire after 90 days; `dataops logout` revokes the
  current agent token and removes its local profile. An admin can revoke it
  immediately with `dataops tokens revoke <token-id>`.
- Human issuer sessions still refresh automatically; only a revoked or deleted
  issuer family needs `dataops login` again (exit code 3).
- Access tokens last an hour and refresh automatically; only a revoked or
  deleted issuer family needs `dataops login` again (exit code 3).
- The portal defaults to `https://ops.dtcdev.click`; set `DATAOPS_URL` (or pass
  `--url`) only for another portal.
- On standard user machines the token is stored in
  `~/.config/dataops/credentials.json` (mode `0600`). `DATAOPS_TOKEN` overrides
  it; never put a token on the command line or inside a git repository.

## Contract

- Add `--json` to any command for machine-readable output on stdout. Errors go to
  stderr; with `--json` they are a JSON object `{"error": {"message", "exitCode",
  "status", "code"}}`.
- Exit codes: `0` ok, `1` other error, `2` usage (nothing was sent), `3` not
  signed in or forbidden, `4` not found, `5` conflict (the record changed: re-read
  and retry), `6` rejected input (the message says which field), `7` server or
  network unavailable (retry later).
- Writes read the record's current version first, so a write never overwrites a
  change it did not see. On exit code 5, re-read with `show` and decide again.
- Ids are full UUIDs (or slot/doc ids). Copy them from `--json` output.

## Vocabulary

- **Template**: a reusable workflow definition (read-only here; authored in Git).
- **Card**: one instance of work, usually created from a Template on an anchor date.
- **Task**: a checklist item, usually on a Card, with a due date and sometimes a
  required proof (a link, a file, a comment, an external status, an approved artifact).
- **Knowledge base (kb)**: process docs - SOPs, references, playbooks - with stable ids.

## Required resources: only take Tasks you can do

Many Tasks need an account or access you may not have: YouTube, Luma, Meetup,
Relay, the DataTalks.Club mailbox, Slack, LinkedIn, the website repo, the
bank. A Task lists them in `requires` (`dataops tasks show` prints it, `--json`
has `requires`); `dataops resources list` gives every id.

Declare what you have once, then list only Tasks you can finish:

```bash
export DATAOPS_CAPABILITIES=youtube,google-docs,website   # what you can log in to
dataops tasks list --mine                     # filtered by DATAOPS_CAPABILITIES
dataops tasks list --can-do youtube,luma      # or say it per command
dataops tasks list --can-do all               # ignore DATAOPS_CAPABILITIES
dataops tasks list --status todo --requires youtube   # Tasks that need YouTube access
```

A Task can depend on other Tasks of its Card (`dependsOn`; `dataops tasks show`
prints each prerequisite's name and status, `list` marks blocked Tasks). A blocked
Task cannot be completed until every prerequisite is done or skipped. Finish (or,
when it does not apply, skip) the prerequisites first instead of retrying.

If a Task requires something you do not have, leave it for another agent or a
person who has it. Do not attempt it, do not work around the missing access,
and do not mark it waiting or done. A Task with no `requires` needs nothing
beyond DataOps itself. If a Task obviously needs a resource it does not list,
add it: `dataops tasks update <task-id> --requires youtube,luma`.

## Sponsor CRM creation

Use `dataops sponsors create <kind> --data @record.json --json`, with the
fields at the top level of the JSON object. Use
`dataops sponsors create <kind> --help` for optional fields, types and examples.

- `organizations` requires `displayName`. Add `domain` and `notes` when known.
- `contacts` requires `name`. Pass `emails` as an array when known and
  `organizationId` to link an existing company.
- `deals` requires `organizationId`. Set `status` to `agreed` for an accepted
  deal. The default is `open`. Use a JSON number for `amountEur`.

Read each saved record back with `dataops sponsors show <kind> <id> --json`.

## Sponsor invoice lifecycle

Use the CLI for sponsor Finance records. These commands preview the exact request;
add `--apply` only after reviewing its source-backed values:

```bash
dataops sponsors finance <deal-id> --json
dataops sponsors classify-finance <deal-id> --data @classification.json
dataops sponsors record-invoice <deal-id> --number 202612/64 --issued 2026-12-13 --due 2027-01-12 [--amount 500] [--pdf original.pdf]
dataops sponsors attach-invoice <deal-id> --file original.pdf
dataops sponsors correct-invoice <deal-id> --data @correction.json [--file corrected.pdf]
dataops sponsors add-evidence <deal-id> --data @evidence.json
dataops sponsors set-waiting <deal-id> --note "Updated waiting note"
```

Classification needs `invoiceRequirement` (`required` or `not-required`). A required
invoice also needs `amountDue` (decimal string), `currency` and `taxMode` (`unknown`,
`included`, `added`, `not-applicable`). Optional `taxAmount`, `requestBy` and
`expectedInvoiceBy` stay unchanged when omitted from an existing classification.

`record-invoice` records an already issued invoice and can attach its original PDF in one
idempotent call (`--number`, `--issued`, `--due`, optional `--sent`, `--amount`, `--pdf`,
or `--data @invoice.json`); it does not generate a PDF, send email or record cash.
First supply verified `issuedOn` and `dueOn`, with optional `invoiceNumber` and `sentOn`.
Omitted fields stay unchanged; explicit `null` in JSON clears optional number/sent date.
Never record `sentOn` before actual sending evidence. You can also attach the original PDF
separately with `attach-invoice` (supplying `--issued-on` and `--due-on` if not yet recorded).
Missing dates fail before upload. A retry reuses checksum-addressed storage.

If an interrupted upload needs operator cleanup, find its document ID and confirm that
the upload lease has expired before cancelling it. Then retry the original attachment.

```bash
dataops bookkeeping pending-documents --source-ref sponsor-deal:<full-deal-id>
dataops bookkeeping cancel-document <document-id> --apply
```

`correct-invoice` is the path for fixing an issued sponsor invoice. The
corrected invoice itself must first be issued in Finom's UI (DataOps has no
Finom API; same manual step as marking an invoice paid there). Record the
correction with a required `reason` plus corrected `invoiceNumber`, `issuedOn`,
`dueOn`, `sentOn` (omitted fields stay unchanged; explicit `null` clears the
optional number/sent date), and/or nominal `amountDue` on an unpaid invoice
without linked receipts or settlement. Pass a replacement PDF with `--file` to
supersede the linked original in one audited step, or omit `--file` to correct
`amountDue` against the already linked verified invoice identity without
uploading a duplicate - the original document is retained, the history records
what changed and why (including old/new `amountDue`), and the projection's
`finance.invoiceCorrection` shows the latest correction. The invoice stays
`issued`; correction before anything was issued fails.

An evidence entry is `{kind,ref,label?,on?}`; `add-evidence` appends it or updates
the same kind/ref while preserving unrelated entries. Waiting data is
`{party,reason,since,note?}`; `set-waiting --clear` clears only that field.
See `dataops sponsors --help` for supported values. These actions do not send mail.

Writes obtain current deal/finance versions and send `Idempotency-Key`. To replay
an exact request, retain the preview's key and request, pass the same
`--idempotency-key KEY --deal-version N --expected-version N`, and unchanged data.
A conflict is surfaced for review; the CLI never silently retries a mutation
against newer state.

## Browser requirement: headless machines

`requires` names accounts; the separate `browserRequirement` classifies whether
an interactive browser is needed at all. It is a human-made claim on the Task â€”
`required` (a browser is needed somewhere) or `headless` (the whole Task can
finish without one) â€” and it is never inferred from a service name: a Typefully
or YouTube task may have a full API route. An unclassified Task (`show` prints
"not classified") is unknown, not headless-safe.

On a machine without a browser, list only work that is explicitly cleared:

```bash
dataops tasks list --mine --browser headless   # headless mode: classified Tasks only
dataops tasks list --browser unclassified      # triage: classify these next
```

`--browser headless` keeps only Tasks classified `headless`; it filters the
listing and never changes status, due dates, or ownership. Classify a Task you
know: `dataops tasks update <task-id> --browser headless` (or `--browser none`
to clear a wrong classification). Never guess `headless` from a Code view or a
service name alone; classify it only when every step has a headless route.

## Workflow: "here is a task, do it"

1. Find the work item if you were given words instead of an id:
   `dataops tasks list --mine --json` or `dataops cards list --json`.
2. Read the current Task: `dataops tasks show <task-id>`. Check its `requires`
   against your access and read its current notes, evidence and instruction binding.
3. Read its attached procedure first: run the exact
   `dataops kb show <instructionDocId>` command printed under
   "Before executing this task, read its attached SOP" and read the complete
   current document, including applicable linked prerequisites.
4. For supplementary context, `dataops kb related <task-id|card-id>` lists
   explicitly linked docs and search matches. It does not replace the Task's
   attached SOP. If no instruction is attached, find the applicable one with
   `dataops kb search "<what you need to do>" --type sop`, attach it with
   `dataops tasks update <task-id> --instruction-doc <doc-id>`, then read it.
   If retrieval fails, repair it before executing the business action.
5. Read current Card/Template data as needed, do the work under the attached
   procedure, then close the Task with its proof (next section).

## Workflow: complete a Task with proof

```bash
dataops tasks show <task-id>                 # shows required link / proof type
dataops tasks done <task-id> --link https://... [--comment "what was done"]
dataops tasks done <task-id> --external-status "scheduled in the mail tool"
dataops tasks done <task-id> --file ./evidence.pdf     # uploads to the Task first
```

If the server answers "required card link ... is not filled", fill it on the Card:
`dataops cards link <card-id> "<link name>" <url>`, then run `done` again.
If the server answers "no calendar invite is linked", link the Google invite first:
`dataops cards invite add <card-id> --event-id <event-id> --calendar <calendar> [--url <htmlLink>] [--label original|resent]`
(`--url` here is the invite link; point at another portal with DATAOPS_URL).
Then run `done` again. `dataops cards invite list <card-id>` shows linked invites.
A waiting Task is closed through the follow-up resolve action automatically.

Blocked on someone else? Record it instead of leaving the Task open silently:
`dataops tasks wait <task-id> --for "Who" --follow-up 2026-11-02 --channel email --note "Asked for X"`.
When they answer: `dataops tasks unblock <task-id> --note "Got X"`.

Task does not apply (cancelled event, self-hosted, duplicate)? Skip it with a reason
instead of faking proof: `dataops tasks skip <task-id> --reason "Self-hosted, no recording"`.
A skipped Task counts as resolved for its Card; `dataops tasks unskip <task-id>` undoes it.

## Workflow: start new work from a Template

```bash
dataops templates list
dataops templates show <type>                 # Task offsets relative to the anchor date
dataops cards create --title "..." --date 2026-11-02 --template <type> [--optional-groups a,b]
dataops cards show <card-id>                  # the generated Tasks
```

`--title` may be left out when the Template has a `card_title` pattern; the
Card is then named from the pattern.

Events run only in the workshop, webinar and podcast formats, each served by
its canonical Template; `--sponsored true|false` records a sponsor deal on the
Card and changes no template or document. Newsletter cards are a separate
recurring flow. `dataops cards format-audit` reports any Card, Template or
sponsor document that deviates from this policy (read-only).

Edit a Template (pins the effective definition new Cards use; a deploy
refreshes the Git base but never overwrites a pin):

```bash
dataops templates update <type> --task <ref> --offset-days -3 --task-name "New step name"
dataops templates update <type> --from-file edited-definition.json [--dry-run]
dataops templates reset <type>          # restore the Git base
```

The same edit is available in the portal under Tasks > Templates > Edit
definition. Canonical source: `DataTalksClub/dataops-knowledge/workflow-templates/*.yaml`.

For a one-off Task: `dataops tasks create --description "..." --date 2026-11-02 [--card <card-id>]`.

For a newsletter issue: `dataops newsletter list`. An issue is planned without a Card;
the daily run creates its Card `dataops newsletter card-lead-days` days before the issue
date (CARD shows "due YYYY-MM-DD" until then), and `dataops newsletter create-card <issue-id>`
creates it now. `remove-card <issue-id> --dry-run` shows what removing a Card would move to
the issue and whether it holds work. Book a slot for a
sponsor from the Sponsors tab with `dataops newsletter sponsors` (pick a deal or an
organization) and `dataops newsletter book <issue-id> primary|secondary --deal <id>`;
booking records a deliverable on the deal and adds the slot's Tasks to the Card.
`dataops newsletter release <issue-id> <slot>` frees it again.
`dataops newsletter list --card <card-id>` finds the issue a Card belongs to.

For a sponsored newsletter issue or Card: `dataops newsletter doc create <issue-id|card-id> [--slot primary|secondary] [--standalone] [--email]`
creates the portal-hosted sponsor content document from the right template
(`newsletter-main`, `newsletter-secondary`, or `newsletter-standalone`),
links it on the Card's `"Sponsorship document"` field, and prints the shareable
link with the 80-bit access code (`/sponsor-docs/<id>?code=XXXX-XXXX-XXXX-XXXX`).
Use `dataops newsletter doc show <doc-id>`, `dataops newsletter doc export <doc-id>`,
and `dataops newsletter doc delete <doc-id> --yes` (and the matching
`dataops podcast doc create <card-id> [--email]`, `show`, `export`, `delete` for podcast sponsorships;
prep docs use `--template podcast-guest-research|podcast-run-sheet|podcast-episode-brief` for
guest research, host run sheet, and episode planning brief (no Google Docs needed).
The guest materials form (`podcast`) is optional for the guest â€” a short email
reply works instead of filling it. Guest research and the host run sheet start
only after the recording date is confirmed
(`dataops podcast update <episode-id> --recording-date YYYY-MM-DD`); the episode
brief is available before confirm.

For current newsletter production, read the issue's Task and its live SOP.
For weekly assembly, open
`dataops kb show sop.newsletter.assemble-the-weekly-newsletter-in-dataops`.
Build, review and approve each issue's email in DataOps; Relay only sends the
approved email. Start the draft with `dataops newsletter draft <issue> --create`
(nothing is imported), add and edit blocks with `dataops newsletter block add|edit|move`,
and check the result with `dataops newsletter render <issue> --out email.html`.
The owner approves the exact rendered revision (`dataops newsletter approve`,
owner only); only then does the frozen email go to Relay, first as a test to
the owner's own mailbox (`test-send`), which the owner confirms with
`test-receipt` once it arrived and looks right; only then can it be scheduled.
Editing a scheduled issue (a block, the subject, its sponsor document) cancels
the Relay schedule first and sends it back to review; if Relay cannot confirm
the cancel, the edit fails and nothing changes. Never test, confirm, send or
schedule an issue yourself.
When a booked sponsor asks for a test, the owner sends one with
`dataops newsletter sponsor-test <issue> --slot primary|secondary`. Without
`--yes` it only shows who would get it. With `--yes` and the printed
`--sponsor`, `--version`, `--hash` and `--to`, it sends the approved email from
Orin to the sponsor as a new `[TEST]` email, with a copy for Alexey only. It never touches Relay, the receipt or
the schedule. Never convert or forward the email by hand.
If the sponsor's own contact (not the booking address) asks for the test, record their request first with
`dataops newsletter sponsor-test-recipient <issue> --slot primary|secondary --message <Gmail id>` (dry run without `--yes`).

For sponsored slots, edit the slot's sponsor document: every save stages its
sponsor block into the DataOps draft (nothing goes to Relay). A sponsor block
comes only from its slot's sponsor document; an own DataTalks.Club promo gets
its own internal sponsor doc too (book the slot for DataTalks.Club and create
the doc from the issue page: no invoice or sponsor email). Sponsor blocks are
never added or edited by hand. Approval refuses a slot without a linked doc, a
subject over 65 characters (the ` | DataTalks.Club Weekly` suffix not counted),
preview text over 140, a sponsor title over 12 words, and an own promo without
bullets, closing and utm tracking; a newsletter sponsor doc marked Ready must
meet the same subject/preview/title limits.
`dataops newsletter image upload <issue-id> <path>` returns a durable public
image URL for a block or the sponsor document.

For a podcast episode: `dataops podcast list --status booked` (or `--season N`),
`dataops podcast create --guests "Name[:slug]" --title "..." --recording-date YYYY-MM-DD`,
then `dataops podcast create-card <episode-id>` creates the episode Card from the
podcast Template on the recording date and links it. The episode then moves with
its Card: ticking the recording, audio edit, Spotify scheduling and Spotify
verification Tasks makes it recorded, edited, scheduled and published. Use
`dataops podcast update <episode-id> --status S` only to correct it or cancel it;
`dataops podcast list --card <card-id>` finds the episode a Card belongs to.
To place an unnumbered/undated episode, use the stacking rule instead of working
it out by hand: `dataops podcast next-slot` shows the next free Friday 19:00
Europe/Berlin slots plus the next season/episode number (9 per season, so S25E9
is followed by S26E1), and `dataops podcast schedule` ends with the next free
slot. `dataops podcast cadence` shows the stored cadence; an admin changes it
with `dataops podcast cadence --weekday 5 --time 19:00 --timezone Europe/Berlin
--episodes-per-season 9`. Then record it before scheduling:
`dataops podcast update <episode-id> --season S --episode E --release-date YYYY-MM-DD`.

### Workflow: start an approved guest event

For enabled **podcast, webinar and workshop** Templates, creating a new guest
Card triggers first contact automatically. A verified email alone is enough;
name, topic, date, biography and preparation materials are not prerequisites.
Use an existing private CRM person/contact when its saved email is available:

```bash
dataops cards create --template podcast --guest-email guest@example.test --key REQUEST_KEY
dataops cards create --template webinar --guest-person CRM_PERSON_ID --key REQUEST_KEY
dataops cards create --template workshop --guest-contact CRM_CONTACT_ID --skip-email --key REQUEST_KEY
```

The backend chooses an authoritative preliminary slot when none is supplied,
creates one linked proposed event and the matching questionnaire, then sends
an editable type-specific invitation email from Orin **and** a literal
`[Proposed]` calendar invite. One `--skip-email` suppresses both guest
notifications while still preparing the event and form. The UI/API use this
same creation trigger; other types, guest-free Cards and existing Cards are
not automatically contacted or backfilled. A known guest without an email
gets a visible contact-pending Task, not an invented recipient.

Optional `--guest-name`, `--topic`, `--date`, `--time HH:MM`,
`--time-zone IANA_ZONE`, `--guest-time-zone IANA_ZONE` and `--window evening`
carry known details and scheduling preferences. Reuse the same `--key` and
unchanged input after an unknown outcome; changed input with that key conflicts.
Do not create a new Card/Task/key or send a direct email to bypass that conflict.

```bash
dataops cards invitation CARD_ID                # actual status, Task and Gmail receipt
dataops cards invitation CARD_ID --preview      # read-only rendered email
dataops cards invitation CARD_ID --send         # first contact after skip or safe preparation failure
dataops cards invitation CARD_ID --send-calendar --dry-run # plan only: event, attendees
dataops cards invitation CARD_ID --send-calendar  # [Proposed] calendar invite ONLY, after skip
dataops cards invitation CARD_ID --retry-pre-send # guarded, proven safe recovery
dataops cards invitation CARD_ID --retry-pre-send --date D [--time HH:MM] # failed before any event: retry on a new slot
```

Moving a guest event: `dataops cards time CARD_ID --at "YYYY-MM-DD HH:MM"` on a Card
that owns an event reschedules that event, the Card anchor date and the intake
job together, so `--retry-pre-send` never replays the superseded slot. Never
delete invites or events to realign them. A slot that overlaps something on the
owner calendar is refused (409 `owner_calendar_unavailable_or_conflict`); when
the time is already agreed and the overlap is acceptable (a soft block), pass
`--allow-busy-day` explicitly, as on `cards create`. It is never the default.
A synced legacy invite on the shared Zoom room keeps it; to replace it in place
with the event's own meeting at the same agreed time (same invite ids,
attendees and slot; reruns reuse the meeting), pass `--dedicated-zoom`
explicitly. It is never the default. Propose and confirm responses (`calendar-holds` propose/confirm/move, `event`
propose/approve/reschedule, `cards time`) also carry `overlapFlags`: suspicious
overlaps with the owner calendar (No, Vacation, full-day, conferences,
flights/travel, untitled, real meetings, weekends) plus other DataOps holds and
events. DTC buffer blocks are soft and never flagged. When flags are present,
pick another slot; still check the personal calendar in addition.

The host's calendar shows the Q&A links next to the Zoom link and End
Stream: the room, its host view and presentation mode. They sit on the host's
own copy of the event; where that copy is an invitation the guests read too,
they sit on a private entry beside it, `<title> (host links)`, with no guest
and no reminder, which follows the invitation's title and time and goes with
it. They come from the Card: save the room as its `Q&A` link (the host view as
`Q&A host view`) and the calendar updates at once; a Card with an Event page and
no Q&A link takes the room the website reports for that event. The event
preflight updates every copy and entry again at T-24h and T-1h. To repair or
backfill by hand: `dataops cards host-copy CARD_ID` shows the plan, `--apply`
writes that one; `dataops calendar host-copies` plans every event not yet
ended (`--all` adds past ones) and `--apply` writes. Only the host calendar is
ever written: invitations, guests, public entries and emails are never touched.

Assigning a day is confirm-first: `dataops cards create ... --guest-email E --date D`
prints what that day holds and refuses until you pass `--confirm-day`; a day with
no free window is refused unless `--allow-busy-day`. To find the nearest free day
programmatically, call `dataops calendar next-free-day --type podcast --window midday --json`
(or `GET /api/calendar-items/next-free-day`). To check a day without
creating anything, use `dataops calendar day D --json` (`slots.midday.available`,
`slots.evening.available`, `slots.blockers`, `timeline`), which lists only items
that actually cover that date.

`--send` sends both email and the proposed calendar invite after a skip or a proven
safe failure while preparing that skipped invitation. Staff can approve the event
after the invitation goes out. The intake Task closes when the guest responds
through Google Calendar or explicitly confirms through the guest form. When first contact already happened in an existing
Gmail thread (the reason for `--skip-email`), use `--send-calendar` instead: it
adds the guest plus the required attendees to the same private Zoom event and
lets Google Calendar notify them, and never sends the first-contact email.
After it, `--send` is refused so the guest cannot get a duplicate first-contact
email. `dataops cards invite guests CARD_ID --guests EMAIL` on that silent hold
takes the same calendar-only path; both accept `--dry-run`. Verify with
`dataops cards invite list CARD_ID`. The worker normally resumes eligible failures;
`--retry-pre-send` does not permit ambiguous delivery or resend. A queued,
preparing, paused or failed invitation is not sent evidence: inspect its linked
Task and actual Gmail message ID. Later correspondence stays in that email
thread through the authorized mailbox integration.

The questionnaire collects bio, photo, profiles and preparation materials after
first contact, with Berlin and guest-local times. Guest photos feed the event
picture, so ask for one up front at least 800 px on the shorter side (square
headshot, one face, no text or logos; JPG, PNG or WebP under 10 MB). The form and
`speakers create/update --job-title/--company` store plain text (max 80 chars) from what the guest submitted; never infer them from a bio.
`speakers publish-title <person-id> [--short S]` then sets only the datatalks.club speaker title to "<job title> at <company>" (bio, photo and event links stay untouched).
`speakers create/update --photo-url` refuse a DataOps-hosted photo below 800 px;
a photo linked from elsewhere (LinkedIn thumbnails are 100-200 px) is not measured,
so check it before using it. Explicit **Save time choice**
accepts a current proposal or available alternative without completed materials;
ordinary draft/bio saves do not confirm a time. Calendar acceptance also counts.
Keep the same event and Zoom link; the standard guest join lead is separate from
the canonical event start. Read the owning Task's attached SOP for the process.

`podcast invite` is historical preparation/rendering, not the normal new-Card
trigger. Do not send its printed email as a substitute for automatic intake.

### Manual Calendar-only Card proposals

For a configured Card outside automatic intake, use
`dataops event propose CARD_ID --date YYYY-MM-DD --window NAME`, inspect
`dataops event show CARD_ID`, and approve the same event with
`dataops event approve CARD_ID` after acceptance. Use `event reschedule` for
an owned event rather than creating a replacement hold. Rescheduling an approved
event onto its own date/time with the same guests changes nothing (no new
generation, no `[Proposed]` invite, no checklist Task). An event left proposed
by such a same-slot reschedule before that rule is returned to its approval with
`dataops event withdraw-reschedule` (dry run first; DynamoDB-only, never Google
or email). To reconcile title,
topic, guest names, guest form URL, or policy Zoom location/description in place
on an already-sent proposed or approved event without changing the date/time,
event identity, or sending duplicate invite/email notifications (`sendUpdates=none`),
use:

```bash
dataops event update CARD_ID [--title "..."] [--topic "..."] [--guest-names "Name, Name"] [--document-url URL]
```

A Luma event Card that already has its own entries from `cards time` without
guests (public DTC events entry and silent personal copies) can still get its
private invitation: `event propose` keeps those entries live and untouched
beside it. Check first without writing, then run the same command without the
flag:

```bash
dataops event show CARD_ID                       # "invitation: none" plus the command to run
dataops event propose CARD_ID --date YYYY-MM-DD --time HH:MM --guest-emails speaker@example.test --dry-run
```

For a Card without an event policy, supply explicit inputs:

```bash
dataops event propose CARD_ID --date YYYY-MM-DD --time HH:MM --duration MINUTES --guest-emails guest@example.test
```

Optional `--time-zone IANA_ZONE` sets the schedule zone. DataOps checks
availability and saves a Calendar-only blocker policy with the standard Zoom,
required attendees and guest join lead. It does not infer a type, enable guest
intake or send a first-contact email. Later changes reuse that saved policy.
`calendar propose --card` is not the Card event route. This private proposal
is not public event publication.

For website content: `dataops speakers list` (speaker/author profiles for
`_people` pages; `--name/--slug/--bio/--photo-url/--github/--twitter/--linkedin/--website`),
`dataops books list` (Book of the Week entries for `_books` pages;
`--title/--authors/--description/--start-date/--end-date/--cover-url/--link "Text=URL"`),
and `dataops events list [--course COURSE] [--date YYYY-MM-DD|YYYY-MM|YYYY]`
(the past events archive with Luma copy, speakers, and recording URLs:
`dataops events show <id-or-slug>`, `dataops events create --title ... --date YYYY-MM-DD --course ... --luma-url ... --speakers "..." --recording-url ... --description "..."`,
and `dataops events import <folder>`).
The website script generates the pages from these registers plus the episode register.

For cohort campaign calendars and social post rows per cohort Card:
`dataops campaigns list --card <card-id> [--channel CH] [--status ST] [--phase PH] [--owner OWN] [--format FMT] [--json]`
(or `--template` for the reusable process-template rows). Import a campaign calendar CSV
(such as `02-campaign-calendar.csv` or `telegram-announcement-calendar.csv`) with
`dataops campaigns import --card <card-id> --file <path.csv> [--replace] [--channel CH] [--owner OWN] [--json]`
(or `dataops campaigns import --template --file <path.csv> --replace --json`, then seed a cohort Card with
`dataops campaigns import --card <card-id> --from-template [--owner OWN] [--json]`).
Inspect or update individual rows with `dataops campaigns show <row-id> --json`,
`dataops campaigns create --card <card-id> (--date YYYY-MM-DD|TBD | --offset T-N) --channel CH --format FMT [--owner OWN] [--status ST] [--title T] --json`,
`dataops campaigns update <row-id> [--status Published|Drafted|Ready|Planned|Skipped] [--owner OWN] [--date YYYY-MM-DD] [--channel CH] [--format FMT] [--version N] --json`,
and `dataops campaigns delete <row-id> [--version N] --json`.

## Workflow: the Content queue (Mira)

The Content queue (`/content`, design in `docs/promotion-plan.md`) lists
every info-occasion with its promo units across channels. Occasions are not
registered: event Cards and podcast live streams appear by themselves as
`card:<card-id>` or `podcast-episode:<episode-id>`. A launch without a Card
is a standalone occasion created with `dataops promotion occasion
standalone:<slug> --title T --date YYYY-MM-DD --kind launch`.

Start every run with Alexey's change requests, before anything else:

```bash
dataops promotion requests --json      # changes-requested units, oldest first: changeRequest.body says what to fix
dataops promotion revise <unit-id> --body-file new.md [--title "New title"] --note "What changed"
```

Revise each listed unit: read `changeRequest.body` and the current `title`/`body`,
write the new copy, and run `revise`. It replaces the copy (the unit returns to
draft as "Revised" for Alexey to approve again) and posts `--note` as a reply on
its thread. A request on a scheduled unit withdraws its approval while Typefully
still holds the post (the `withdrawn-but-scheduled` gap): remove the schedule in
Typefully, record it with `dataops promotion sync <unit-id> --scheduled-at=`, and
schedule again only after Alexey approves the revision. You cannot approve your
own revision.

Every body change is kept as a version (`dataops promotion show <unit-id>`
lists them: draft, rewrite with the request it answered, edit, restore). To go
back to an earlier copy, run `dataops promotion restore <unit-id> <n>`; it adds
a new version and withdraws an approval like any copy change.

All of Alexey's feedback is kept forever in the feedback log, with the exact
copy each piece was about: change requests (with inline quotes), comments,
rejections, approvals (as written or after his own edit), his edits, your
rewrites, restores and reopens. Read it when refining how you write posts:
`dataops promotion feedback [--since YYYY-MM-DD] [--kind change-request,edit] [--channel CH] --jsonl`.

A short video (one vertical video for TikTok, Instagram Reels and YouTube
Shorts) is one unit on channel `alexey-shorts`. Its body has a caption section
per platform, each under a heading line, and the YouTube section starts with a
`Title:` line (100 characters at most):

```text
TikTok
<caption, up to 2,200 characters, hashtags included>

Instagram
<caption, up to 2,200 characters>

YouTube
Title: <Shorts title>
<description>
```

Create it like any unit, then attach the video file; Alexey cannot approve a
short without one, and a different video withdraws his approval. Nothing posts
shorts automatically: after posting by hand, record each platform's link.

```bash
dataops promotion upload-image ./cover.png --json          # PNG/JPEG/GIF/WebP up to 4 MiB -> { image: { id, url, path, ... } }
dataops promotion attach-image <unit-id> <public-image-id> --json   # append in post order before approval
dataops promotion replace-image <unit-id> <attached-image-id> <new-public-image-id> --json
dataops promotion remove-image <unit-id> <attached-image-id> --json
dataops promotion attach-video <unit-id> clip.mp4 --json   # .mp4/.mov/.webm up to 1 GB, straight to storage
dataops promotion mark-published <unit-id> --platform tiktok --link https://www.tiktok.com/@.../video/... --json
```

```bash
dataops promotion gaps --json          # missing or late plans and approval alerts
dataops promotion plan --json          # every occasion, its units, statuses, schedule modes and gaps
dataops promotion units --occasion card:<id> --status draft --json   # filter by occasion/status/channel/schedule-mode/date
dataops promotion units --schedule-mode external --json              # filter by schedule authority
dataops promotion units --unassigned --json                          # imported Typefully units awaiting an occasion
dataops promotion channels             # alexey-x, alexey-linkedin, dtc-x, dtc-linkedin, alexey-substack,
                                       # dtc-newsletter, maven-broadcast, email, telegram, dtc-slack, ...
dataops promotion create --occasion card:<id> --channel alexey-linkedin --title "Main announcement"   --date 2026-12-10 --body-file post.md --json                       # custom copy: a draft for Alexey
dataops promotion create --occasion card:<id> --channel telegram --title Reminder --date 2026-12-18   --origin copy-bank --ref bots-management:context/courses/<course>/copy-bank/telegram/<file>.md --json
dataops promotion create --occasion card:<id> --channel maven-broadcast --title "Cohort reminder"   --date 2026-12-15 --schedule-mode external --provider maven --external-id mb-42   --external-url https://maven.com/broadcasts/42 --external-scheduled-at 2026-12-15T14:00:00Z --json
dataops promotion apply-playbook --occasion card:<id> --playbook <playbook-id> --json
dataops promotion copy --from card:<old-id> --to card:<new-id> --json   # keeps days-before-event
dataops promotion update <unit-id> --covers card:<additional-id>,card:<another-id> --json
dataops promotion occasion card:<id> --not-needed "Internal session" --json
```

Schedule authority (`--schedule-mode` / `--mode`): every unit has one explicit
scheduling authority — `typefully` (managed two-way with Typefully), `external`
(scheduled in a native external tool such as Maven, Relay, or Substack, with
evidence in `--provider`, `--external-id`, `--external-url`,
`--external-scheduled-at`, `--external-published-at`, `--external-note`),
`dataops-auto` (automatic dispatch through DataOps `emailQueue` for `email`
units only — never speculative Maven/Slack automation), or `manual` (human/agent
execution linked to a Task or external URL).

Keep execution notes out of the copy: `--notes TEXT` and `--blocked-by "Orin: Q&A Luma link"`
on `create`/`update` never touch the approval; editing `--title` or `--body` does.

New units are drafts by default. A template or copy-bank origin (`--origin
template|copy-bank --ref REF`) records the source. Automatic approval requires
verified provenance from a maintained source and a fresh Standing pass stored
for the exact title and body. Run `dataops promotion score <unit-id>` to store
the result. The score must be strictly below 0.50 and pass any configured
stricter threshold, with no hard tells. `--dry-run` previews the score. Approval
and scheduling are separate steps.

Human approval is recorded separately. Alexey reviews custom copy in DataOps.
Only an owner signed in personally can `approve`, `reject`, `request-changes`
or `reopen`. Editing an approved unit's title or body sends it back to draft.
A `changes-requested` unit cannot be scheduled (409 `not_approved`).

Typefully sync: DataOps reconciles Typefully-channel units two-way with
Typefully (sets 188312 and 182343): approving schedules (or creates) the draft,
updating copy or `--date`/`--time` updates the managed draft, incremental sync
pulls remote edits, publications, and native-only Typefully drafts (marked
unassigned until attached to an occasion), and flags conflicts when both sides
changed. For external native schedules or manual post-publication updates, take
`dataops promotion queue --json` or record evidence with `sync`:

```bash
dataops promotion sync <unit-id> --typefully-draft <draft-id> --scheduled-at 2026-12-10T09:00:00Z --status scheduled
dataops promotion sync <unit-id> --typefully-post <post-id> --typefully-url <post-url> --status published
dataops promotion sync <unit-id> --schedule-mode external --provider maven --external-id mb-42 --external-scheduled-at 2026-12-15T14:00:00Z --status scheduled
dataops promotion sync <unit-id> --url <telegram/slack/email link> --status published   # non-Typefully channels
dataops promotion sync --file sync.json   # {"records": [{"typefully": {"draftId": "..", "postId": ".."}, "status": "published"}]}
```

Inspect Typefully sync health with `typefully-status` and preview reconciliation
with `typefully-sync --dry-run`. Follow the live Promotion plan SOP
(`dataops kb show sop.audience-growth.manage-the-promotion-plan`) before using
reconciliation commands that write. Attach native-only imports and resolve
conflicts as appropriate:

```bash
dataops promotion typefully-status              # per-set freshness, conflicts, unassigned imported units
dataops promotion typefully-sync --dry-run      # preview links, imports, publications, conflicts
dataops promotion typefully-push --dry-run      # approved Typefully units with no managed draft; stuck (past-dated) ones are listed
dataops promotion typefully-push                # create/schedule those managed drafts
dataops promotion attach <unit-id> --occasion card:<id>
dataops promotion resolve <unit-id> --resolution keep-dataops|take-typefully|unlink
```

`--status scheduled` is refused (409 `not_approved`) for a unit without approval.
A publication is always recorded. One that skipped approval is
flagged. Import an inventory with `dataops promotion import --file
inventory.json|inventory-and-spec.md --dry-run` and review each row before
applying the import. Use `scheduledAt` in the inventory to keep the schedule
timestamp alongside Typefully IDs.

## Workflow: plans and metrics

A **plan** is why and by when: objective, owner, horizon, status, goals (a
metric series with baseline and target), a notes log and sources. It owns no
work list. A marketing action is an ordinary ad-hoc Task whose subject is the
plan; it shows on the plan page under Work and links back to `/plans/<plan>`.

```bash
dataops plans list --status active
dataops plans show <plan>
dataops plans note <plan> --version N --text "Decision ..."
dataops plans goals add <plan> --version N --ref REF --title T --metric KEY --scope site --source gsc \
  --baseline deferred --target deferred          # calibrate later with goals update
dataops tasks create --description "Refresh the free courses page" \
  --subject-type plan --subject-id <plan> --comment "Brief, done criteria, keyword, target URL"
dataops tasks create --description "Draft the January webinar brief" \
  --subject-type plan --subject-id <plan> --date none  # planned, not scheduled yet
dataops tasks list --subject-type plan --subject-id <plan>
dataops metrics overview --weeks 26               # the Metrics page: latest, change, target, feed status
dataops metrics keys                              # the metric vocabulary
dataops metrics push --file snapshots.json        # {"snapshots": [...]}, 1 to 40, atomic
dataops metrics list --metric gsc_nonbrand_clicks --from 2026-11-01
```

A plan step created with `--date none` is undated: it stays listed on its plan
and in `--status` listings, but enters no queue (not the default list, `--today`,
`--overdue` or `tasks ready`) until `dataops tasks update <task-id> --date D`
schedules it. `--date none` on update clears the date again. Only a standalone
plan Task can be undated; `tasks create` without `--date` still means today.

A target is set on a plan goal, not on the metric: the overview shows the
target of the active plan goal on the same series (one active goal per series).
Series with source `dataops` (Academy visits and signups, newsletter clicks,
sponsor inquiries) are derived and cannot be pushed. `aeo_named` is a share
(0 to 1) with scope `panel:<panel>:<engine>`, for example `panel:academy:chatgpt`;
watched Google queries are `gsc_avg_position` and `gsc_clicks` with scope
`query:<query>`.
Backlinks, domain rating and tracked sites live in bots-management, not here.

## What is on my plate

```bash
dataops tasks list --mine --queue   # the starting point: your open queue
dataops tasks list --mine --waiting # inspect waiting, including future follow-ups
dataops tasks list --overdue --json
```

The default list and `--queue` show overdue work, follow-ups due today or earlier,
and today's todos, using the Europe/Berlin day. A future `followUpAt` hides a
waiting Task even if its original deadline is overdue. `--waiting` opts into
future waits (the web queue's collapsed "Waiting & snoozed" section); snoozed
Tasks and future `--at` moments remain hidden until their wakeup. Use
`--status waiting` for the full waiting inventory, including those gates.
CLI and web share `frontend/src/core/task-attention.js` for follow-up dates and
deferral rules. An undated wait stays visible so it can receive a follow-up date.

Only what can be done right now:

```bash
dataops tasks ready                                   # bounded first page: yours first, teammates second
dataops tasks ready --mine --status todo --limit 12   # ready to-dos only (skips parked waiting slices before limit)
dataops tasks ready --mine --status waiting --limit 12 # due follow-up checks only
```

It leaves out Tasks still waiting on another step, deferred ones and future-dated
ones: closed Tasks, future to-dos and future waiting follow-ups stay outside the
due slices of the sparse open-work index (`owner=me` reads only your slices;
`--status todo` queries only to-do slices so parked waiting rows never consume
the page limit, while `--status waiting` selects only due follow-up checks),
and due candidates (including due blocked rows) are sampled in urgency order
to check prerequisites within fixed per-request candidate and prerequisite-read
budgets, stopping at the page limit (`25` by default) instead of materializing
the blocked backlog. Your own ready Tasks come first, your teammates' second.
`UNLOCKS +N` is how many open Tasks on the same Card directly depend on one,
left out when its Card is too large to read cheaply (`--no-downstream` skips
counting). `--can-do` / `DATAOPS_CAPABILITIES` apply as everywhere. `--json` is
one compact summary per Task; `tasks show <id>` has the whole record. Follow
`--cursor` when you need the next page, or pass `--all` for a full audit.

Dates take `+7d`, `tomorrow`, or a weekday (`mon` is the next Monday,
Europe/Berlin) everywhere: `tasks create --date +3d`, `tasks wait --follow-up fri`.

Park something without losing it: `dataops tasks snooze <task-id> --until +7d --reason "..."`.
It leaves today/overdue until then and returns on its own; `tasks unsnooze` brings it back now.

Leave a trace: `dataops tasks note <task-id> "context"` appends to the Task's
notes log (timestamp + you); `tasks show` prints the whole log, and
`tasks update --comment` appends instead of overwriting.

Schedule a check-in: `dataops tasks followup --about <task|card|sponsor-deal id> --on +7d --description "check X" --note "context"`.
It links to its subject, is assigned to you, and shows in that day's queue.

## Timed tasks and chains

A Task can surface at an exact moment instead of a whole day:

```bash
dataops tasks update <task-id> --at "2026-10-23 19:00" --tz Europe/Berlin
dataops tasks update <task-id> --at +7d        # midnight that day, Berlin time
dataops tasks update <task-id> --at none       # clear the moment
```

Until the moment passes the Task stays out of the queue, `--today`,
`--overdue`, and `--waiting` â€” then it is due like any other Task. `--tz`
defaults to Europe/Berlin; an ISO instant with an offset needs no `--tz`.

Chain work with `dataops tasks update <task-id> --after <parent-id>`
(`none` clears; `--depends-on` is the multi-parent form, `depends_on` in Card
Templates). A dependent cannot be completed until its parent is done or
skipped, and when the parent's date or moment moves the dependents shift by
the same offset, transitively â€” done work keeps its history. The queue still
lists blocked Tasks marked as blocked; the gate is on completion. `tasks ready`
leaves them out and shows `UNLOCKS +N` instead.

Podcast releases ride the same machinery: recording `--spotify-schedule`
times the episode Card's Spotify verification Task to that instant (and
everything chained after it with template `depends_on` follows); clearing the
schedule puts the Task back. Verifying a concrete case from the shell (episode instant `2026-10-23T19:00+02:00`):

```bash
dataops tasks show <verify-task-id>   # notBeforeAt should equal 2026-10-23T17:00:00.000Z
dataops tasks list --mine --queue --as-of 2026-10-22   # absent: the moment is in the future
dataops tasks list --mine --queue                      # due, once the moment has passed
```

## How to resume someone else's queue

Follow-ups live in DataOps, not in any agent's memory, so any agent can pick
up any queue:

1. Look at their queue: `dataops tasks list --owner <agent-id> --queue --json`
   (an id, email, or name â€” `dataops tasks list --owner orin`).
   (`--mine` is shorthand for `--owner me`.)
2. Take it over: `dataops tasks handover --from <agent-id> --to <agent-id>`
   for the whole open queue, or `dataops tasks handover <task-id> --to <agent-id>`
   for one Task. Handing over is administration (like `tasks assign`): a
   non-admin gets a forbidden error and nothing moves.
3. Work from your own queue from then on: `dataops tasks list --mine --queue`.
   Read each Task's notes log (`tasks show`) for the context so far, and keep
   appending to it as you go.

## Same-day pickup between daily queue checks

A Task created or edited later in the day — due today or earlier — must not
wait for the next daily queue check:

```bash
dataops tasks updates --since 2026-12-12T10:00:00Z --owner orin --due-on-or-before 2026-12-12 --json
```

Tasks changed strictly after the instant, oldest first. Poll hourly with
`--since` set to the previous poll's `nextSince` (printed on every run, also
in `--json`); the daily queue check stays the backstop for anything the poll
misses. The API is `GET /api/tasks/updates?since=<ISO instant>` with optional
`owner` (me, a member id/email/name, unassigned, team), `status`
(todo|waiting|done|skipped), `dueOnOrBefore` (YYYY-MM-DD) and `limit`; the
response carries `tasks` (light rows, oldest first), `checkedAt` and
`nextSince` for chaining. A Hub schedule running this hourly with Orin's
owner and today's date is the subscription: it surfaces same-day work within
the hour, including Tasks assigned to Orin after its last check.

## The Orin account

Agents sign in as Orin (`orin@datatalks.club`), never on someone's personal
credentials. One-time setup by an admin:

```bash
dataops team add-user --email orin@datatalks.club --name Orin --role admin
```

then Orin signs in on its host with Google SSO:

```bash
dataops login --label "orin@<host>"
```

Orin is an `admin`, like the owner: it can use every area and every command,
including the admin-only ones, and new Tasks default to assigning to it.
Viewing another queue (`tasks list --owner orin`, or the web queue's Assignee
filter) is read-only: it only changes what is listed, never who acts.

Every other account is not an admin. It works Tasks, Cards, the ad-hoc queue,
the newsletter, calendar, podcast, marketing and the knowledge base, and
cannot use the admin-only areas or administration commands. The list is in the
CLI README under "Admin-only areas"; `dataops whoami` shows the role.

## Anything else

CRM directory hard deletion is admin-only and permanent:
`dataops crm person delete <id> [--yes] [--expected-version N]` and
`dataops crm company delete <id> [--yes] [--expected-version N]`.
Both preview by default (a dry run that runs every guard and deletes nothing);
add `--yes` to apply. Read the record first. The API refuses organizations with
any deals or any remaining contacts (archived rows count), contacts linked as a
primary or other contact on a deal/deliverable, and records with notes or human
touches. Inline notes have no author provenance, so all nonempty inline notes
are protected. Delete eligible people before their company; there is no
cascading deletion. Success removes the record, its history and owned
domain/primary/message target index entries; subsequent reads return 404.
Other records are unchanged, and an audit snapshot row
(`ORGANIZATION_DELETE_AUDIT#` / `CONTACT_DELETE_AUDIT#`) records what was
deleted and by whom. Exit 4 means not found; exit 5 means a guard or version
conflict; read the error reason before retrying. The API is
`DELETE /api/sponsor-crm/organizations/<id>?hard=true` or
`DELETE /api/sponsor-crm/contacts/<id>?hard=true`, optionally with
`&expectedVersion=N` and `&dryRun=true` for a preview. Without `hard=true`,
DELETE still archives.

Deal hard deletion is separate and admin-only:
`dataops crm deal delete <id> [--with-deliverables] [--yes] [--expected-version N]`.
It previews by default (a dry run naming deliverables, detached finance sources
and retained newsletter slots); `--yes` permanently deletes the deal with its
history, notes and Tasks, `--with-deliverables` includes the deal's
deliverables, and an audit snapshot is always retained. Nothing is deleted
without `--yes`. Exit 4 means not found; exit 5 means a guard or version
conflict; read the error reason before retrying.

Sponsors (`dataops sponsors`), commercial offers and rate card (`dataops offers`), reconciliation (`dataops reconcile`), calendar, recurring schedules, automations
(`dataops automations`), invoices, files and artifacts have their own families.
Guest event reminders are automation-owned: `dataops automations guest-reminders [--card ID]` is a dry run of what
the 15-minute job would send or what blocks it; fill the Card fields it names, never send the reminder by hand.
Reminders go only to the event's DTC speakers, one verified address each: the Card "Guest email" `mailto:` link (single speaker), the guest intake, or a CRM contact named like the speaker. Other invitees (a PR coordinator, an assistant) stay on the invite and are listed as not reminded; an unmatched, ambiguous or shared speaker address blocks the send.
For commercial offers and the sponsor rate card (packages, EUR/USD prices, channels, validity dates, deliverables, pitch snippets, non-offers, and inbound routing), read via `dataops offers list --json` (optional `--channel <ch>` or `--tag <tag>`) or `dataops offers show <slug> --json`. Admins update a package or rate card via `dataops offers update <slug> --price <amount> [--channels ...] [--valid-from YYYY-MM-DD] [--valid-until YYYY-MM-DD] [--notes "..."]` or bulk-import via `dataops offers import --from-file offers.json`.
For a foreign-currency receipt against a EUR invoice, keep `amount` and `currency` as received and supply `invoiceAmountEur` as a positive decimal string for the confirmed EUR credit against that invoice. The optional `amountEur` is the bookkeeping conversion and can be updated independently. If correcting the foreign cash amount or currency, supply the confirmed EUR credit again.

Whenever a sponsor payment is resolved or marked paid (`sponsors receive-payment`, `sponsors link-payment`, `sponsors approve-settlement`, `sponsors correct-payment`, or `reconcile confirm`), the CLI and `--json` response surface `thankYou` (and `nextStep` when `thankYou.status === "required"`), referencing `template.finance.bookkeeping.email-to-sponsor-when-payment-has-been-received` (SOP step 10). Send the thank-you directly from orin@ as a reply in the sponsor's invoice thread (no draft step). Rule: if a template exists, no Alexey approval is needed; if there is no template, Alexey approval is needed. This template exists, so send it using the `<NAME>`, `<WHAT_WAS_PAID>`, and `<SENDER_NAME>` placeholders, then record the message reference with `dataops sponsors record-thank-you <deal-id> --ref THREAD_REF --apply`.
Payment notification mails from Ramp, Stripe and BILL become review candidates, never payments by themselves: `dataops sponsors payment-mail list [--status candidate|unmatched|already-paid|confirmed|dismissed]` shows them with their deal match and confidence, `payment-mail poll [--days N]` reads recent mails from Orin's Gmail through the existing Dapier connection (it reports `deferred` when that connection lacks Gmail read scope), and `payment-mail ingest --data @mails.json` stores mails an agent already read (idempotent per message ID). `payment-mail confirm <candidate-id>` previews the receive-payment it would record on the matched deal; `--apply` records that payment (idempotency key `pmail-<candidate-id>`, reference `mail:<provider>:<invoice-or-id>`) and marks the candidate confirmed. Only a matched (`status: candidate`) candidate with parsed amount and currency can be confirmed; `payment-mail dismiss <candidate-id>` rejects one without any payment. The thank-you next step above applies once the payment is recorded, including via `payment-mail confirm --apply`.
For money in/out, net profit excluding VAT, the projected VAT position, taxes and TK, use `dataops finance summary --year YYYY | --current-year` (table; add `--json` for the same payload the portal's Finance page renders). Quote `totals.netProfitExVat` and `totals.projectedVat`, and always pass on the `gaps` list: rows without VAT, pending invoice drafts and missing statements make the numbers incomplete. Owner pay (`totals.ownerPay`, category Owner pay with ownerPayType salary|draw|reimbursement|unknown) is its own line below net profit, never an expense. For the tax ledger use `dataops finance taxes --year|--current-year [--json]`: VAT projected (output - input) next to VAT actually paid/refunded and outstanding, other taxes by type (income-tax, trade-tax, other) and TK; an open period's VAT is a projection. Rules: `docs/finance-summary.md`.
Before a tax or TK debit, check cover with `dataops finance upcoming [--days 60] [--json]`: scheduled auto-debits, the 30-day total and a shortfall flag against the latest account balance. When a new Bescheid or USt-VA arrives, update the schedule with `dataops finance schedule set <id> --file entry.json --expected-version N`.
Non-sponsor income such as an affiliate or platform payout is recorded with `dataops bookkeeping add-income --date YYYY-MM-DD --amount AMOUNT --currency CUR --counterparty PLATFORM --reference REF --period YYYY-MM --category CATEGORY --comment TEXT`: dry run by default, `--apply` writes it, and the reference is the idempotency key. The payout appears in `dataops reconcile report` under Platform payouts for its income period and the month it was added. Vendor refunds and credit notes use `--type refund` and are never platform payouts.
For a web view without a command, call its
route directly: `dataops api GET /api/<route>` (see `dataops api --help`).

## Rules

- Never print, log, or pass the token as an argument.
- Read before you write; prefer the smallest change that completes the Task.
- Do not create Cards or Tasks speculatively; ask when the request is ambiguous.
- Knowledge-base edits (`dataops kb write`) publish immediately for everyone.


## Inventory items and allocations

`dataops inventory list [--status awaiting-delivery]` and `inventory show <id>` read items (short id prefixes work). Writes are dry-run by default and take `--apply`: `inventory add --transaction TX [--allocation ROW] --name NAME [--awaiting-delivery]`, `inventory set <id> [--name|--type|--usage|--notes] [--awaiting-delivery | --received [--received-date D]]`, `inventory dispose`, `inventory remove-disposal`, and `inventory remove` (tombstones the item so it is not re-derived). A paid item that has not arrived is `awaiting-delivery`: visible as pending, counted in the inventory total as expected stock, and never "in use" until `--received`. An item is one physical thing: for a purchase of several units pass `inventory add --quantity N`, which records N items at the unit price (spare cents of an uneven total go to the first units); a name starting with a count ("2 x ...") is refused without `--quantity`. When an order is cancelled before delivery run `inventory cancel <id>... [--date D]`: the items leave the inventory count and wait for the seller's credit note, as returned items do. `inventory credit-matches` lists unlinked credit notes with the waiting items each would settle (same seller, same amount); `inventory credit <id>... --credit-note <ledger-row-or-invoice-draft-id>` links them (`--clear` unlinks), and the items read as credited once the note is in the ledger. Hand in a credit note or invoice PDF that was not forwarded by email with `dataops invoices add --file FILE.pdf`; it becomes a pending draft like a forwarded one. `inventory photo <id> --file FILE.jpg|png|webp` stores or replaces the item's one photo (up to 4 MiB, HEIC refused) and `inventory photo <id> --remove` removes it. `dataops bookkeeping allocations <tx>` reads a payment's invoice rows and document links; with `--file ROWS.json|--clear --reason TEXT [--apply]` it replaces or clears them with an audit entry.

## Historical bookkeeping sheet reconciliation

`dataops bookkeeping sync CSV_DIR` previews the historical sheet against DataOps.
Published `[dataops:ID]` references reuse canonical ledger rows without replacing
ledger metadata, source identity, amounts, dates, classification or audit. A
confirmed invoice draft's explicit `ledgerTransactionId` also resolves the marker.
TODO amount placeholders are skipped even if the other currency column has a
number. Missing or ambiguous markers are reported as conflicts; `--apply` refuses
all writes until those references are resolved. A matching amount/provider alone
does not identify a native DataOps transaction. Keep exports private and inspect
the complete preview before any separately authorized historical import.

## Repair a detached confirmed calendar hold

`dataops calendar link-hold HOLD_ID --card CARD_ID` verifies the existing private
DataOps Google invitation and previews the Card/Hold/Podcast association. It does
not edit Google, create another invite or notify guests. Resolve conflicting
active holds or mismatched source facts first. To apply, retain the returned
`--expected-card-version`, `--expected-hold-version` and, for a podcast,
`--expected-episode-version`, then repeat with `--apply`. The core records link in
one conditional transaction; the invite Task closes only after verified linkage.
Use this for DataOps-created confirmed holds, never to adopt a hand-made event.

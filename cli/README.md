# DataOps CLI

A command line client for the same `/api/*` and docs routes the portal frontend
uses. There is one API and one identity model; the CLI is a second client, not a
second backend. It is built to be driven by AI agents as well as people: every
command has `--json` output, a stable exit code, and `--help` with examples.

## Install

```bash
npm link --workspace dataops-cli   # or: node cli/bin/dataops.mjs <command>
```

## Sign in

```bash
dataops login                       # the production portal, https://ops.dtcdev.click
dataops login --url http://localhost:3000
```

`login` starts the shared issuer's RFC 8628 device grant at
`https://oauth.dtcdev.click`. The CLI prints a short code and a URL; open the
URL in a browser **on a machine you already trust**, sign in with the workspace
Google SSO (the issuer only admits verified @datatalks.club accounts), and
approve the code. The CLI polls until you confirm, then stores the access and
refresh tokens. This works over SSH, where a loopback redirect would open a
browser on the wrong machine.

Only approve a code you started yourself. The issuer's approval page names the
client, the requested scope, and the session that confirmed it.

## Credentials

Credentials are stored in `~/.config/dataops/credentials.json`, one entry per
portal URL. POSIX systems use mode `0600`; Windows access follows filesystem
ACLs. `DATAOPS_TOKEN` and `DATAOPS_URL` override the stored profile; without
`DATAOPS_URL` the CLI talks to `https://ops.dtcdev.click`, the right default.

Access tokens last one hour and the CLI refreshes them automatically with the
stored single-use refresh token (rotating it on every use). The issuer owns
issuing and revoking: `dataops logout` revokes the refresh family at the
issuer and clears the local copy, and the portal's token list pages are gone
with the API-token store they served.

On Linux, refreshing a stored session requires `flock` from util-linux. The
empty `credentials.json.refresh-lock` file stays in place so processes sharing
the credential file always lock the same inode. On other platforms, if a crash
leaves this file behind, remove it only after confirming all processes using
that credential file have stopped. Sign in separately on each host so each
host has its own refresh-token family.

Tokens act as the user who approved them: every permission check behaves
exactly as it does in the web UI, and task history records that user's name.

`DATAOPS_CAPABILITIES=youtube,luma,...` declares the resources this agent can
use; `dataops tasks list` then shows only Tasks whose `requires` it covers
(same as `--can-do`; `--can-do all` ignores it).

## Commands

`dataops --help` lists every family; `dataops <family> --help` shows its
subcommands, flags, and examples.

| Family | What it covers |
| --- | --- |
| `tasks` | `ready` (bounded first page of only what can be done right now: due, not snoozed or timed for later, every prerequisite resolved; yours first, teammates second, `--mine --limit N` reads only your due open slices, `--status todo` skips parked waiting slices before the page limit while `--status waiting` checks due follow-ups, `UNLOCKS +N` for what waits on a Task or `--no-downstream` to skip counting), the work queue (`list --mine --queue` is the starting point; `batches` or `list --batches` groups same-day Card/subject Tasks into ordered sittings; `--requires`, `--exclude-requires`, `--can-do` filter by required resources), `show` (with the notes log), `create` (`--date` defaults to today), `update` (`--date none` leaves a standalone plan Task undated until it is scheduled; `--depends-on` sets prerequisite Tasks; blocked Tasks cannot be completed), `done` with proof, `reopen`, `wait` / `followed-up` / `followup` / `snooze` / `unsnooze` / `unblock`, `note`, `handover`, `assign`, `delete` |
| `resources` | `list` the resource ids a Task can require (youtube, luma, mailchimp, ...) |
| `cards` | `list`, `show` (with Tasks), `create --template`, `update`, `stage`, `link`, `public`, `park` / `resume`, `archive` / `unarchive`, `template-update` |
| `templates` | `list`, `show`, `create`, `update`, `reset`, `delete`, `sync` (see Template editing below) |
| `kb` | knowledge base: `search`, `related <task|card>`, `show`, `tree`, `ls`, `resolve`, `backlinks`, `history`, `write`, `publish` |
| `newsletter` | issues, sponsor slots and each issue's email built in DataOps: `list`, `show`, `create`, `update`, `draft`, `block`, `render`, `approve`, `test-send` (to the owner), `test-receipt`, `sponsor-test` (to the booked sponsor, cc Alexey), `sponsor-test-recipient` (record the sponsor's own request as the proof recipient), `schedule` (owner, via Relay) |
| `erasure` | verified personal-data erasure for one person: `open`, `discover`, `export`, `erase`, `status`, `retain`, `receipt`, then `upload-export`, `draft` and `mail-status` for the original-thread reply, plus `authorize-replay` / `replay` / `expire` and `synthetic-check`. Exit 7 means the case is partial; blanket confirmation is refused while any source is unresolved |
| `podcast` | episodes: `list`, `show`, `create`, `update`, `create-card`, `delete` |
| `speakers` | website speaker/author profiles: `list`, `show`, `create`, `update` |
| `books` | Book of the Week entries: `list`, `show`, `create`, `update` |
| `events` | past events archive (Luma descriptions, speakers, recordings): `list` (`--course`, `--date`), `show`, `create`, `update`, `delete`, `import` |
| `event` | unified Card event lifecycle: `propose`, `approve`, `reschedule`, `update` (silent in-place metadata/Zoom reconciliation with `sendUpdates=none`), `release`, `show`, `retry`, `poll`, `withdraw-reschedule` (audited, DynamoDB-only return of a same-slot reschedule to its approval), `reconcile-card` (preview-first, DynamoDB-only recovery of a DataOps-origin `card:<id>` invitation) |
| `livestream-rehearsals` | isolated Unlisted livestream rehearsals (`create`, `show`, `finish`) |
| `calendar` | read-only events (Cards, podcast episodes, newsletter issues) and open slots |
| `promotion` | Promotion plan: `plan`, `gaps`, `queue`, `channels`, `show`, `create`, `update`, `delete`, `attach-image` (existing DataOps public image), `approve`/`reject` (owner), `sync` (Typefully ids and status, or `--file`), `copy`, `occasion`, `apply-playbook`, `playbooks`, `playbook`, `import` (`--dry-run`) |
| `plans` | why and by when: `list`, `show`, `create`, `update`, `note`, `goals add` / `show` / `update` / `remove`. A plan's work is ordinary Tasks: `tasks create --subject-type plan --subject-id <plan>`, `tasks list --subject-type plan --subject-id <plan>`; `--date none` adds an undated planned step |
| `metrics` | weekly metric series: `overview` (every adopted metric with latest value, change, plan-goal target and feed status; `--weeks N`), `keys` (the vocabulary), `push` (one snapshot or `--file`, atomic batch of up to 40), `list` |
| `campaigns` | cohort campaign calendar / social post rows on a cohort Card (or the reusable `--template` rows): `list` (`--channel`, `--status`, `--phase`, `--owner`, `--format`), `show`, `import` (`--file`, `--from-template`, `--replace`), `create`, `update`, `delete` (optimistic `--version`) |
| `recurring` | schedules that generate Tasks |
| `automations` | `list` every scheduled or triggered job with its last and next run; `set` the settings they read (admin) |
| `email-queue` | the email outbox: `list` (with the Berlin send days), `show`, `review` (the exact revision and its token), `create`, `edit` (`--attach FILE-ID[=NAME]`: private Task files or library documents as attachments, always owner-reviewed), `import`, `approve` / `approve-batch` (owner), `reject`, `request-changes`, `hold` / `release`, `retry`, `rerender`, `receipt`, `forecast`, `backlog-task`, `drain` (`--dry-run`), `settings` |
| `files`, `artifacts` | Task files and artifacts |
| `public-images` | Durable public images (`/api/public-images`): `upload <path>` (returns public image ID and immutable `https://` URL for `promotion attach-image` and public docs) |
| `sponsors` | CRM records, messages, deal history and finance |
| `invoices` | bookkeeping invoice drafts |
| `bookkeeping` | `show <transaction-id> [--json]` reads all stored fields, void state, audit entries, and document/evidence links using portal authentication (GET only; unknown IDs exit 4, unauthorized exits 3), `set <transaction-id>` updates category, subtype, and/or booked EUR amount (dry run unless `--apply`; every update records before/after values and actor in the row audit; `--category` and `--subtype` also work on a payment a sponsor deal holds), `review <YYYY-MM>` lists what keeps the month's accountant outputs back (rows pending review, expenses without a category), `mark-reviewed <YYYY-MM> (<row-id>... \| --all)` and `unmark-reviewed <YYYY-MM> <row-id>...` set and undo the review mark (dry run unless `--apply`), `sync` transactions from the bookkeeping sheet (dry run unless `--apply`), `classify` missing Type/Category/Period from a provider's history, `add-income` records a bank-less income row — a platform payout by default, or `--type refund` for a vendor refund/credit note (a contra-expense row credited to the vendor's balance, keyed `credit-note:<number>`, never a platform payout; `--evidence`/`--document` link the credit-note PDF), `facts` reads unattached invoice PDFs for match suggestions |
| `company` | company/vendor details for sponsor onboarding (admin): `show` (`--section bank|tax|address`), `set` (`--data`), `set-bank`/`delete-bank`, `import --from-file` (dry run unless `--apply`); bank values encrypted in the secrets store, every bank read audited |
| `team`, `users` | the team directory (ids for `--assignee`/`--owner`) and the workspace default assignee; adding a person: `add-user` (admin; only added people can sign in); a person leaving: `handover`, `reassign`, `disable-user`, `enable-user`, `delete-user` (admin); accounts: `users list` (a non-admin sees id, name, role and disabled only), `users show` (admin) |
| `api` | any other route: `dataops api GET /api/<route>` |
| `secrets` | API keys, tokens and shared service logins (admin): `list [filter]` (names + field names, never values), `get` (`--field`, `--out`), `set` (`--field KEY=VALUE`, bare `--field KEY` reads stdin, `--from-file`), `delete`; values encrypted at rest, every access audited |
| `login`, `logout`, `whoami` | credentials |
| `agent-guide` | the workflow guide for agents ([skill/SKILL.md](skill/SKILL.md)) |

## Add speakers to an existing private invitation

```bash
dataops cards invite guests CARD_ID --guests 'speaker@example.test,colleague@example.test' --json
```

Keep the comma-separated value quoted, especially in PowerShell: the npm
PowerShell wrapper otherwise receives an array instead of one CSV argument.

This adds attendees to the Card's existing private Zoom invitation and sends
Google Calendar updates. Existing attendees, responses, time and meeting details
are retained. Repeating the command does not send another update when everyone
is already invited. Public listings and silent public event calendar entries are rejected;
the command does not create or convert calendar events. On a guest Card created
with `--skip-email`, the silent proposed hold is sent as the `[Proposed]` calendar
invitation only (guest plus required attendees, Zoom, Google notification) and the
first-contact email is never sent; `dataops cards invitation CARD_ID --send-calendar`
does the same. Add `--dry-run` to see the planned attendees without changing anything. Use `cards invite list`
and the calendar readback to verify the invitation afterward.

## Event pages: where people register

New events are published on the DTC site straight from the Card, and people
register on the site's own Event page. Set the public description and website
speakers, then publish once; DataOps records the listing's UUID and `public_url`
on the Card and syncs every later save (see `docs/card-public-event.md`):

```bash
dataops cards public CARD_ID --description-file public.md --speakers ada=PERSON_ID
dataops cards public CARD_ID --publish --wait   # the explicit first Publish
dataops cards public CARD_ID                    # status; --retry repeats a failed sync
```

A Card whose `Event page` link already points at a native event is adopted by
that link, never republished. `--check` first compares it with the website
event (read-only); an empty Public description takes the website text exactly:

```bash
dataops cards link CARD_ID "Event page" https://datatalks.club/events/<public_id>/<slug> --add
dataops cards public CARD_ID --check
dataops cards public CARD_ID --publish --wait
```

A published event Card also holds the livestream opt-in; datatalks.club runs
the stream and its schedule, and DataOps shows its state read back (see
`docs/card-livestream.md`):

```bash
dataops cards livestream CARD_ID                          # opt-in, sync and website state
dataops cards livestream CARD_ID --mode auto              # or manual / off
dataops cards livestream CARD_ID --privacy unlisted --zoom-meeting 81234567890
dataops cards livestream CARD_ID --zoom-meeting event     # use the event's Zoom link again
dataops cards livestream CARD_ID --retry                  # after the website reports a failure
```

A new webinar, workshop or podcast Card starts with the livestream on
(Automatic); `--mode off` turns it off. `--privacy` or `--zoom-meeting`
alone keeps the Card's mode and never turns it off. A sponsored event's
listing is not published from the Card: link its existing Event page
(`dataops cards link CARD_ID "Event page" URL`) and, once it is verified to
be the Card's event, the opt-in is sent there and nothing else is.

Use the native HTTPS event URL returned by the site,
`https://datatalks.club/events/<public_id>/<slug>`. Links saved on the
pre-cutover `prod.datatalks.club` host still work and are read as their
`datatalks.club` URL. The Event page is the link `cards time` puts
on the public DTC events calendar entry, the newsletter Upcoming Events block
uses, and the Q&A announcement shows. Cards already published on Luma keep
their Luma link and fall back to it while they have no Event page; a Card
without a Luma link cannot gain one.

## Create the private invitation after the public event entries

`cards time` without guests gives a public event Card (one with an Event page,
or a legacy Luma link) its own attendee-free entries: the public DTC events entry and silent personal copies. A private Zoom
invitation can still be added afterwards; those entries stay live and untouched
beside it and are never converted into the invitation.

```bash
dataops event show CARD_ID --json                                    # no invitation yet: lists the entries and the command
dataops event propose CARD_ID --date 2026-12-01 --time 17:00 \
  --guest-emails 'speaker@example.test' --document-url https://example.test/speaker-doc --dry-run
dataops event propose CARD_ID --date 2026-12-01 --time 17:00 \
  --guest-emails 'speaker@example.test' --document-url https://example.test/speaker-doc
dataops event approve CARD_ID                                        # sends the confirmed invitation
```

`--dry-run` runs every check the real propose runs and prints the invitation it
would make (window, Zoom room, attendees, notifications) and the entries it
would leave alone, without writing to the Card, Google Calendar or email. A
refusal is a `409 event_conflict` (exit code 5) whose message names the cause,
such as an active event on the Card. Re-timing the Card afterwards with
`cards time` moves the invitation and the public event entries together; `event release`
cancels the invitation only.

## Preview a livestream rehearsal's launch email

The website's public event scheduler starts checking for a ready stream link
10 minutes before the scheduled start. It queues `event-launch` once the
link is ready for that start. An isolated rehearsal has no audience.
Use Relay to preview the published template with the verified rehearsal URL.

Set `rehearsal_id` to the rehearsal UUID and `template_version` to the
published `event-launch` version used by the website. With a Relay operator
profile, set `relay_template` to
`/api/admin/clients/<website-client-id>/transactional/templates/event-launch`.
If you're using a website Relay client profile, use
`/api/transactional/templates/event-launch` instead. Check the published
version with `relay api GET "${relay_template}/versions"`.

```bash
set -o pipefail
rehearsal_launch_payload() {
  dataops livestream-rehearsals show "$rehearsal_id" --json |
    jq -e --arg id "$rehearsal_id" --argjson version "$template_version" '
      .rehearsal |
      select(($version | type == "number" and . > 0 and floor == .) and
        .id == $id and .state == "prepared" and .ready == true and
        .providerPrivacy == "unlisted" and .thumbnailSet == true and
        (.watchReady | type == "string" and test("^https://www\\.youtube\\.com/watch\\?v=[A-Za-z0-9_-]{11}$"))) |
      {template_version: $version, context: {
        event_title: .title, stream_url: .watchReady,
        event_url: "https://datatalks.club/", qna_url: "https://datatalks.club/",
        user_name: "Internal rehearsal", site_name: "DataTalks.Club"
      }}'
}

payload=$(rehearsal_launch_payload) &&
  printf '%s\n' "$payload" | relay api POST "${relay_template}/preview" --data-file -
```

The command stops before preview if the rehearsal lacks a verified link.
Check that `published` is true and `missing_context` is empty. Verify that
the HTML and plain text both contain the exact `stream_url`. Use the site
root for `event_url` and `qna_url` because the rehearsal has neither page.

After checking the preview, set `internal_recipient` to an approved internal
mailbox on Relay's `TRANSACTIONAL_TEST_SEND_ALLOWLIST`.
Relay rejects the request when the allowlist is empty or the address is absent.

```bash
fresh_payload=$(rehearsal_launch_payload) &&
  [ "$fresh_payload" = "$payload" ] &&
  send_payload=$(jq -e --arg email "$internal_recipient" '
    select($email != "") | . + {email: $email}' <<< "$fresh_payload") &&
  printf '%s\n' "$send_payload" | relay api POST "${relay_template}/test-send" --data-file -
```

Relay queues this test immediately. Check its message ID with
`relay status <message-id>` using the website Relay client profile. Record
the inbox receipt time and the watch URL separately from the expected notice
time (10 minutes before the scheduled start). Each test-send request can queue
a new message.

## Reconcile duplicate ledger rows

Voiding and restoring a ledger row are admin-only, require a period and reason,
and are dry runs unless `--yes` is supplied. Voiding also requires the active
ledger ID it duplicates; the backend verifies that both rows are in the period
and that their signed amount, currency and counterparty match within three days.

```bash
dataops reconcile void-ledger <duplicate-id> \
  --period YYYY-MM \
  --reason "duplicate of <retained-id>" \
  --duplicate-of <retained-id>
dataops reconcile void-ledger <duplicate-id> \
  --period YYYY-MM \
  --reason "duplicate of <retained-id>" \
  --duplicate-of <retained-id> --yes
dataops reconcile restore-ledger <duplicate-id> \
  --period YYYY-MM \
  --reason "restore after review"
dataops reconcile restore-ledger <duplicate-id> \
  --period YYYY-MM \
  --reason "restore after review" --yes
```

Voided rows remain stored with their evidence links and row audit history, and
their actions are recorded in the month's audit log. They leave normal ledger
lists, totals and reconciliation. `dataops bookkeeping show <id> --json` reads
the retained row and its audit. Restore is refused if its duplicate twin is no
longer active with matching facts, or if the month is closed; reopen the month
before making a correction.

### Correct stale EUR components

A published, invoice-linked foreign-currency ledger row keeps its bank-verified
`amountEur`; the gross, net and VAT EUR components are derived from it with
exact cent arithmetic (net + VAT always equal the verified amount). If those
components were left stale by an earlier indicative conversion, preview and fix
them with the supported action. Preview is the default and prints the
`--expected-updated-at` lock for the apply.

```bash
dataops reconcile correct-eur <ledger-id> --period YYYY-MM   --reason "stale indicative components" --proof "<bank evidence reference>"
dataops reconcile correct-eur <ledger-id> --period YYYY-MM   --reason "stale indicative components" --proof "<bank evidence reference>"   --apply --expected-updated-at <value from the preview>
```

Optional `--gross`, `--net` and `--vat` supply explicit values; they must equal
the verified amount (gross), sum to it to the cent, and be within one cent of the
derivation. The action refuses closed months, voided or non-invoice rows,
changed rows and rows without payment-date evidence. Original amounts, dates,
invoice link, tax treatment and payment proofs are never changed; the audit and
the month log record the change and the apply reads the row back.

## Template editing

`templates list` and `show` read the effective definition. Git stays the
canonical default: `update` pins a whole validated definition over the Git
base, and a deploy seed advances the base without touching a pin. Cards
already created keep their stored snapshots until the existing Card
template-update preview/apply moves them.

- `templates create --from-file def.yaml` (admin) creates a custom template.
- `templates update <id|type> --task <ref> --offset-days <n>`
  (or `--from-file def.yaml`) pins the whole definition; `reset`
  restores the Git base.
- `PUT /api/templates/:id` takes `{ expectedVersion, revision,
  definition }`; `POST /api/templates/:id/reset` and `DELETE
  /api/templates/:id` take `{ expectedVersion, revision }`. The pair is
  required: a stale pair fails with 409 and the current template.
- An exported file carrying its own `version`/`revision` supplies the pair
  (explicit `--expected-version`/`--revision` flags win over the file; the
  file wins over a fresh fetch), so offline edits apply against the
  revision they were read at.
- `?dryRun=true` previews `create`, `update`, and `reset` without writing;
  `delete` has no dry run. Only unused custom templates can be deleted
  (`template-in-use` otherwise); Git templates are pinned, reset, or left
  alone. Creating and deleting require an admin; pinning and reset allow
  any active operator or admin.

### Git stays canonical without a deploy

A push to `dataops-knowledge` main runs its CI
(`.github/workflows/validate.yml`): after validation and the knowledge
publish, a `sync_workflow_templates` job runs `templates sync`, which calls
`POST /api/templates/sync` under the workflow's GitHub OIDC identity and
re-seeds the live Templates from `workflow-templates/*.yaml` — the same
reconciliation a deploy runs. `sync` accepts no other credential: an
interactive user (admin included) gets 405, by design. Templates edited here
survive that sync: a pinned Template keeps its definition and follows the new
Git base (the sync reports pinned types), and a custom Template is untouched
unless a Git template later claims the same type, which fails closed instead
of overwriting. The practical consequence for a non-developer operator:
create, update, pin, and reset Templates self-serve through the CLI or the
portal Templates page — no Git access and no Developer are involved, the
server applies the same validators the knowledge repo's CI enforces, and a
later knowledge-repo push never silently reverts an edit.

## Output and exit codes

Human-readable output by default; `--json` prints the result as JSON on stdout.
On failure, the message goes to stderr — as `{"error": {"message", "exitCode",
"status", "code"}}` under `--json`.

| Code | Meaning |
| --- | --- |
| 0 | ok |
| 1 | any other error |
| 2 | usage: unknown command, bad or missing argument; nothing was sent |
| 3 | not signed in, token rejected (401), or the role forbids it (403) |
| 4 | not found (404) |
| 5 | conflict (409): the operation conflicts with current state; the API message explains the conflict |
| 6 | the API rejected the input (400/422); the message names the problem |
| 7 | server error or network failure; retry later |

### Admin-only areas

Accounts are `admin` or not. Finance (`finance`, `reconcile`, `tuition`,
`vies`), bookkeeping (`bookkeeping`, `inventory`, `invoices`), the CRM (`crm`,
`sponsors`, `newsletter sync`), `sales-campaigns`, the email queue
(`email-queue`, and `erasure draft` and `erasure mail-status`, which queue and
read back the erasure reply there), Documents (`library`,
`esign`), user administration (`users show` and the `team` commands that add,
hand over, disable, enable or delete an account), `tokens`, `secrets` and
`company` are for admin accounts only. The portal enforces this: a non-admin
gets `403` with `code: admin_only_area` and the `area`. For a signed-in person
whose role is not admin the CLI also leaves those commands out of `--help` and
refuses them before sending anything, exit 3:

```
Bookkeeping is available to admin accounts only (signed in as val@datatalks.club, role operator). If your role changed, run `dataops whoami`.
```

Under `--json` the error carries `code: "admin_only_area"` and `area` (plus
`status: 403` when the portal refused). The role is cached on the stored login
by `dataops login` and refreshed by `dataops whoami`; help never calls the
portal. With no cached role (API tokens, service credentials, `DATAOPS_TOKEN`)
everything is listed and the portal decides. The table is
`src/adminAreas.mjs`; a test fails when a command calls a closed API without
being listed there. `email` (template mail for a Task, `/api/email-templates`)
and `queue` (the ad-hoc intake queue, `/api/queue`) do not touch the email
queue and stay open to every account.

Writes read the record's current version first and send it, so a write never
overwrites a change it did not see.

## Knowledge-base search

`dataops kb search` queries the server's docs index (`GET /search`). The index
is built with `zerosearch-node` from the active knowledge publication, kept in
memory for that publication, and rebuilt when a new publication becomes active
(an edit in the web editor, a restore, an import) or a new deployment starts.
The CLI never downloads the corpus.

`dataops kb related <task-id|card-id>` lists the documents the Task, its Card,
and its Template link explicitly, then the best search matches for their
titles.

## Publishing a knowledge-repo commit

`dataops kb publish [--head REV] [--repo DIR] [--dry-run]` makes the DataOps
knowledge store match a commit of a knowledge checkout for every managed file
(`content/`, `_docs/`, `workflow-templates/`, `document-templates/`). It
compares each file's prod sha256 (`GET /knowledge/manifest`) with the commit
and, where they differ, with every version Git ever recorded for that path:

- prod holds a version Git recorded (or never had the file): Git's copy is
  published, including restores of older versions and deletions;
- prod was edited after a version that is still Git's copy: the edit is left
  for the daily mirror to bring into Git (reported as "prod ahead");
- prod was edited and Git changed the file too: it is left untouched,
  reported, and the command exits 5 after publishing everything else.

Prod's side of that comparison comes from `GET /knowledge/history`. Changes
go out in one request (split only above the API's request size), chained by
`expectedRevision` from the revision that was checked. The knowledge
repository's GitHub Action runs this command after its checks pass,
authenticated by the workflow's GitHub OIDC token.

GitHub signs that token for about five minutes, shorter than a full
`kb mirror`. Inside the runner that minted it (`ACTIONS_ID_TOKEN_REQUEST_URL`
is set), the CLI asks the workflow's token endpoint for a successor before the
one in `DATAOPS_TOKEN` expires, so a run may outlast one token; anywhere else
an environment token stays static.

## Agents

Agents use the same device flow; there is no separate agent account. On each
host run `dataops login --label "<agent>@<host>"` and have a person approve the
code on the issuer's page. The session acts as that person, so label it per
host; revoke a host with `dataops logout` there, or revoke the whole family
from the issuer.

Run `dataops agent-guide`, or install [skill/SKILL.md](skill/SKILL.md) as an
agent skill. It covers setup, the output contract, and the
common workflows: find the docs for a task, close a Task with proof, start a
Card from a Template.

## Invoices

Invoice details include original-document provenance, extraction method and
evidence, missing payment evidence, review revision, audit history, and separate
Dropbox and spreadsheet results. Verify invoice and actual payment values for the
current revision to publish automatically. Use `edit --verified` to save
corrected values and verify the new revision in one action, or `verify` to
verify an unchanged reviewed revision. Extraction alone never marks values
verified. A verified/confirmed response can still contain incomplete
publication; inspect both destination states and use `retry` to reconcile
unfinished work. Reprocessing an intake stages drafts and does not verify fields
or publish. `readiness` reports configuration checks without exposing
credentials. `document` returns a short-lived private PDF URL; treat it as
sensitive.

`invoices edit` accepts `--transaction-date`, `--paid-date`, `--counterparty`,
`--description`, `--amount`, `--currency`, `--amount-eur`, `--statement-ref`,
`--quantity`, `--subtype`, `--period`, `--category`, `--comment`, `--payment-evidence`,
`--account-context`, `--invoice-number`, `--archive-required true|false`, and
`--archive-exception-reason`. Supply empty strings to clear a field. The API owns
validation, revision checks, verification, and provider reconciliation.
`--verified` is an explicit declaration that you checked the invoice and actual
payment evidence; it triggers automatic publication only if required evidence
is complete.

Agent and invoice-reader service credentials are separate:
`dataops login --service-token-stdin --url URL` configures a shared-issuer
service client (pass `{"clientId","clientSecret"}` on stdin). The issuer
binds each client to the portal API with fixed scopes — the invoice-reader
client holds `invoice:read`, the automation client `dataops:read/write` —
enabling automated invoice ingestion and CRM/task operations on remote
runners; each mint lasts 15 minutes.
Agent hosts (for example the Hetzner runner) use this login: with the CRM
scopes the same credential reads and writes CRM directories, records, DNC
flags, and direct follow-ups (`dataops crm followups`,
`dataops crm company followup <id> --on +7d`). Without the CRM scopes the
portal answers `403` on every `/api/sponsor-crm/*` route.

## Tests

```bash
npm test --workspace dataops-cli            # unit tests against a fake portal
npm run test:e2e --workspace dataops-cli    # the real binary against a local backend
```

## Adding commands

Add a module under `src/commands/` that exports `summary`, `help`, and
`commands`, and register it in `FAMILIES` in `src/cli.mjs`. `apiFor(args)` in
`src/session.mjs` returns the signed-in client; it handles auth and errors.

### Accountant payment readiness

Native accountant CSV/TSV requires an explicit `period=YYYY-MM` query;
year/all/missing selections return a Select Month error. The portal uses its
existing selected month. Native report, readiness, and package responses include
`reportPeriod`; disposition fingerprints are bound to that month. Invoice issue
dates alone never establish a cash payment month.

Native accountant CSV/TSV and month package exports return HTTP 409 with
`blockers` when the explicitly selected report month's payment, amount or required evidence is
unresolved. Each blocker includes `period`, `rowId`, `rowDigest`, `status` and
`reason`. `--draft` does not waive this check. Reconciliation previews remain
available with `dataops reconcile month YYYY-MM --json`; the view includes
`version`, `paymentReadiness`, and audited `invoiceDispositions`.

An operator who has independently verified that an invoice remains unpaid can
record that decision without deleting or altering its source:

```sh
dataops reconcile disposition ledger:invoice-id --period 2031-07 \
  --kind verified-unpaid --reason "Invoice is still outstanding" \
  --evidence "Receivables register verification reference" --digest CURRENT_ROW_DIGEST --version CURRENT_MONTH_VERSION
```

Use `--kind deferred --target-period 2031-08` for an explicitly verified later
period. Both kinds require a reason and an evidence reference. The API is
`POST /api/reconcile/months/YYYY-MM/invoice-disposition` with `rowId`, `kind`,
`reason`, `evidence`, `rowDigest`, `version`, and (for deferred) `targetPeriod`.
It requires the existing finance administrator permission. Stale month versions
or source digests are rejected. Any later change to the reviewed invoice or
payment facts invalidates the decision for export. Missing bank matches never
create unpaid/deferred decisions automatically.

For a finance export readiness conflict, `--json` writes its error to stderr with
exit code 5 and HTTP status 409. `error.details` retains only the documented
`reportPeriod` and `blockers` fields (including row identities and reasons).
Native draft packages and direct accountant CSV/TSV API calls use the same error
contract and write no report content or package files when blocked.

Before those payment and evidence checks, every accountant output of a month
(CSV, TSV, HTML, snapshot, archive, package) is refused while a row of the
month is pending review or an expense has no category. The refusal is HTTP 409
with `code: "month_not_ready"`, the plain message (for example `November 2031
cannot be exported yet: 3 rows pending review, 5 rows without a category.`),
`reasons` (`pending_review` and `unclassified`, each with `count` and `rowIds`)
and the blocking `rows`. The CLI prints the message and `Show the rows: dataops
bookkeeping review YYYY-MM`; under `--json`, `error.details` keeps
`reportPeriod`, `reasons` and `rows`. A posted row is reviewed with `dataops
bookkeeping mark-reviewed`, a forwarded invoice with `dataops invoices verify`.
An unpaid or deferred decision recorded for an invoice draft counts as its
review for that month. Tax, health-insurance and owner-withdrawal rows are
exempt. Income needs no category and Type never blocks.

The accountant report also accepts `format=html` through the same read-only API:

```sh
dataops api GET '/api/bookkeeping/reports/accountant?period=YYYY-MM&format=html' --json
```

The JSON response keeps `reportPeriod`, `format`, `count`, `excludedCount` and
`content`; `content` is an escaped semantic four-column HTML table suitable for
an email body. It uses the same report rows, cash-date ordering, EUR values and
readiness gates as CSV/TSV. HTML retains the original cell text and line breaks;
spreadsheet-only formula protection is unnecessary in escaped HTML text.

Podcast register deletion is admin-only. Inspect with
`dataops podcast delete <episode-id> --dry-run` (read-only); execute with `--yes`.
The server requires an allowlisted, exactly confirmed episode version, cancelled
status, no publication/history evidence, no existing Card or Tasks, and no active
recording hold. A stale `cardId` whose Card and Tasks are gone is safe. Preview
reports blockers and identity fields; `--yes` cannot override them. Only the row
is removed: no email, calendar cancellation, or public event changes occur.
After deletion, `podcast show` exits 4 and both default and cancelled lists omit
the id (the date index can briefly lag the write).

Candidate policy entries are deliberately unconfirmed. Confirmation requires a
reviewed change to `backend/src/podcast/episodeDeletion.ts` after the exact UUIDs
are confirmed on the private intake; record the observed version and evidence
reference, without copying private operational details into this repository.
Names and CLI flags cannot grant authorization.

## Privacy workflow

`dataops privacy --help` shows the synthetic operator workflow. For an isolated
round trip with an erase retry, restricted replay, snapshot expiration, and a
restore drill, run:

```bash
dataops privacy synthetic-check --synthetic --retention-seconds 60 --json
```

The duration in this command applies to its disposable fixture. Use
`--url https://ops.dtcdev.click` to check the deployed portal's health in the
same run. The workflow executes against built-in local fixtures. The health
request has no credentials, subject data, or request body.

See [Privacy CLI coverage and artifacts](../docs/privacy-cli.md).

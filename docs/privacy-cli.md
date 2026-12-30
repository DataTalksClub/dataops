---
title: "DataOps Privacy CLI"
summary: "Synthetic operator workflow and authoritative source coverage for subject erasure and recovery."
doc_type: reference
tags:
  - cli
  - privacy
  - restore
systems:
  - dataops
  - relay
  - website
related_docs:
  - docs/restore-drill.md
---

# DataOps privacy CLI

The `dataops privacy` command currently runs against fixed synthetic Website
and Relay fixtures. Source-coverage output remains partial. Real data is
disabled pending source integrations, an explicitly configured retention
policy and a verified authorized basis for processing. The CLI accepts no real
subject identifier.

## Run the fixture

Run `dataops privacy synthetic-check --synthetic --retention-seconds 60 --json`
for a disposable fixture. The command simulates one lost acknowledgment, retries
the same plan, verifies erasure again, authorizes and repeats one replay,
reapplies verified erasures to a separate restored copy, and expires the
restricted archive. An optional HTTPS portal URL adds an anonymous health
check. Deployment runs both checks.

For separate operator phases, use a fresh private case directory outside any
checkout and a separately stored private file containing a 32-byte random key.

1. Run `dataops privacy init --synthetic --case-dir DIR --retention-seconds SECONDS`.
   Choose the fixture duration explicitly.
2. Run `dataops privacy preview --synthetic --case-dir DIR`. Inspect
   `operator/preview.json` for the exact identity, proposed recipient data,
   source outcomes and approval digest. A partial read has no approval.
3. Run `dataops privacy erase --synthetic --case-dir DIR --approval DIGEST --key-file FILE`
   after reviewing the plan. The CLI writes `recipient/inventory.md` and
   `recipient/data.json`, then seals the separate restricted snapshot before
   the first mutation. The CLI verifies absence from a fresh read and writes
   `recipient/receipt.md`. Retry any partial operation with the same digest.
   Operation failures return exit 7 when the CLI can report partial outcomes.
4. For a deliberate synthetic replay, run
   `dataops privacy authorize-replay --synthetic --case-dir DIR --confirm`.
   The command records approval locally in `operator/replay-authorization.json`.
   Run `dataops privacy replay --synthetic --case-dir DIR --approval DIGEST --key-file FILE`
   with that separate digest. Relay contact recovery keeps delivery disabled
   and leaves subscription state erased.
5. Run `dataops privacy expire --synthetic --case-dir DIR` to process
   expiration and refresh the receipt. Replay is refused at the expiration
   timestamp. Until the file is removed, the receipt discloses that the
   restricted copy still exists.
6. Run `dataops privacy restore-drill --synthetic --case-dir DIR` to reapply
   verified erasures to a separate seeded copy before it would become active.
   The fixture verifies erasure again without enabling sends.

The `recipient` directory contains the human inventory, machine-readable data
and receipt. The `operator` directory contains the preview, audit, approvals and
fixture state. The `restricted` directory contains AES-256-GCM ciphertext
authenticated against the case, approved plan and expiration. Keep the key
outside the case and all repository, Hub and logging surfaces. The drill uses
local file permissions and a fixture audit. After a hard stop, confirm the prior
CLI process has exited before removing an abandoned `operator/lock` directory.

## Check the Relay adapter

Use `dataops privacy synthetic-check --synthetic --retention-seconds 60
--relay-adapter /absolute/path/to/launcher --json` to exercise Relay itself
alongside the original fixture. Point the launcher at Relay's
`manage.py privacy_adapter` command and pass its arguments and stdin through.
The launcher must share the private temporary case directory with the CLI.
See the [Relay adapter protocol](https://github.com/DataTalksClub/relay/blob/main/docs/privacy-adapter.md).

DataOps stores the recipient projection before requesting erasure, retries
it, asks Relay for a fresh absence check and requests separate restore
authorization. The output contains aggregate counts and verification flags.
The temporary synthetic case is removed when the command exits. Relay reports
partial coverage and refuses real data.

## Authoritative source coverage

| Source | Repository evidence | Coverage gate |
| --- | --- | --- |
| Website | [Account and import models](https://github.com/DataTalksClub/website/blob/2102f511c/accounts/models.py), [event registration models](https://github.com/DataTalksClub/website/blob/2102f511c/event_registrants/models.py), [survey models](https://github.com/DataTalksClub/website/blob/2102f511c/surveys/models.py), [privacy specification](https://github.com/DataTalksClub/website/blob/2102f511c/_docs/specs/07-security-privacy-operations.md) | Confirm account and guest identities, imports, course and event records, surveys, Slack access, projections and delivery queues with the owning intake. The [restore fence](https://github.com/DataTalksClub/website/issues/258) also needs verified evidence. |
| Relay | [Contact and delivery models](https://github.com/DataTalksClub/relay/blob/0b6d9d3/mailing/models.py), [scoped contact export](https://github.com/DataTalksClub/relay/blob/0b6d9d3/mailing/services/contact_import_export.py), [contact anonymization](https://github.com/DataTalksClub/relay/blob/0b6d9d3/mailing/services/api.py) | The existing contact API is one portion of coverage. Confirm tenant scope, linked records, inbound and queued mail, consent, retained copies, independent verification, safe replay and restore suppression with Relay. |
| DataOps | [Execution data and backup boundaries](restore-drill.md), [DataOps architecture](architecture.md) | Verify subject data in work, CRM, documents, intake, audit, projections and their configured stores with their owners before claiming coverage. |
| Legacy CMP | [Archived Course Management Platform](https://github.com/DataTalksClub/course-management-platform) and the website's CMP learner import/claim models | Obtain archive, backup, migrated-record and lawful retention evidence from the custodian. An archived repository establishes code status only. |
| DTC Slack moderation archive | [Published website privacy policy](https://github.com/DataTalksClub/website/blob/2102f511c/templates/public/legal/privacy.html) | The archive can contain deleted public messages, attachments and moderation decisions. Verify the archive and retained copies with the moderation service owner. |
| External Slack | [Website Slack-access models](https://github.com/DataTalksClub/website/blob/2102f511c/slack_access/models.py) | Website membership records, the moderation archive, and external Slack workspace or provider outcomes are tracked separately. The workflow sends no requests to Slack. |
| Mailchimp | Excluded by request | Report as excluded. |

Service owners must authorize source-specific identity lookup, field allowlists,
and independent verification. Cross-service agreement needs a case-bound
idempotency key and stable subject/scope binding for each mutation. Production
recovery needs managed encryption and separate access, expiration enforcement
and deletion evidence, verified replay authorization, and an audit that survives
restoration. Normal disaster recovery must consult verified erasure records
from outside the restored snapshot and reconcile affected queues before opening
access or enabling dispatch. A retained or unresolved copy must appear in the
receipt with its disposition. A broad recovery export or general-purpose
contact export does not supply these guarantees.

## Per-person erasure flow (`dataops erasure`)

For a verified subject, use `dataops erasure run`. It reuses the same case,
export approval, recovery copy and receipt as the individual operator phases.
Open the restricted Task and follow the live SOP to verify the requester and
approve the exact address and scope before running the command.

```sh
dataops erasure run --task TASK-ID --case-dir PRIVATE-DIR \
  --verification-ref VERIFICATION-REF --subject-stdin --key-file PRIVATE-KEY \
  --backup-manifest VERIFIED-WEBSITE-BACKUP < VERIFIED-SUBJECT-FILE
```

The first run reads one verified email from stdin. Keep the case directory
and 32-byte key private and outside the checkout. The command previews and
exports, then asks on the operator terminal for the exact approval digest.
Review `recipient/data.json` and `operator/preview.json` before entering it.
`--approval DIGEST` supplies a previously reviewed digest for the exact same
export. A changed export requires a fresh approval. `--prepare-only` records
source outcomes and stops at the approval gate. Resume with the same Task,
case directory and key, omitting `--subject-stdin` and `--verification-ref`.
The command records readbacks, unresolved errors and timing on the Task and
exits 7 for a partial run. The confirmation is a separate operator action.

| Source | Run behavior |
| --- | --- |
| Website | `dtc privacy erasure preview`, `export`, `apply`, and independent `verify` through the scoped website service credential. `apply` requires a current verified backup manifest. This is the first source erased. |
| Mailchimp | With the authorized API key in `DATAOPS_ERASURE_MAILCHIMP_TOKEN`, checks every audience by exact address, exports member data, permanently deletes the approved member records and reads every audience back. |
| Relay, Slack workspace, Slack moderation poller, Slack moderation archive, Luma, DataOps, backups | Uses the respective authorized operator adapter when installed. Missing coverage remains open. Relay verification must confirm the do-not-readd safeguard. |
| Legacy CMP | No calls to CMP. Import the custodian's recorded decommissioning disposition. |

Use `--prior-evidence PRIVATE-JSON` when carrying completed source work forward.
The file is a private array with `source`, `status`, `evidenceRef` (the ID of an
existing note on the Task), and optional `records` (the reviewed prior export
for that source). Statuses are `erased_verified`, `none_found`,
`retained_disposition` and `decommissioned` (legacy CMP only). If a previously
erased source lacks its pre-erasure copy, the run preserves its readback and
holds confirmation until that copy is provided. Import the file again with
the `records` once they are available.

Owner-provided adapters are configured with absolute executable paths in
`DATAOPS_ERASURE_<SOURCE>_BIN` (uppercase, hyphens replaced with underscores).
They receive the phase (`preview`, `export`, `erase`, or `verify`) as their only
argument and an exact subject envelope as JSON on stdin. The successful JSON
results contain `counts` for preview, `records` for export, and `absent`,
`counts`, `safeguardsPreserved`, and `controlUnchanged` for verification. The
`erase` envelope includes the reviewed `records` and `counts` plus a stable
`idempotencyKey`. The adapter must check the exact reviewed selection before
mutation, honor the key across retries and preserve independent suppression
where applicable. Return a nonzero exit and `{"error":{"code":"CODE",
"request_id":"ID"}}` on failure. DataOps records the provider code and request
ID when supplied and generates an attempt ID when the provider supplies none.

Rules the flow enforces:

- A live subject is read from stdin, never from arguments. The case directory
  must be outside every git checkout. Case and verification references must be
  opaque.
- The recipient export is built from explicit allowlists and then checked: a
  credential-like field name or any email other than the subject's rejects it.
- Erasure runs only for sources whose export was written. Verified zero-match
  sources resolve by independent readback. A retry skips verified sources. A source that cannot
  export, cannot be reached or fails is tracked (`uncovered`, `export_blocked`,
  `failed`) and blocks blanket confirmation. `retain` records an operator
  disposition with an opaque evidence reference. `receipt --confirm-complete`
  is refused until every source is resolved.
- The restricted recovery snapshot is sealed with AES-256-GCM before the first
  mutation, expires, and is bound to the case and approval. Live case retention
  is fixed at seven days from export. Before writing the export, the CLI queues
  a persisted `atd` job on the operator host that removes the local export,
  restricted snapshot and any temporary provider artifacts at the first
  scheduled minute on or after that deadline.
  If the host cannot queue expiry, live export fails before writing the copy.
  `dataops erasure expire --case-dir DIR` can rerun local cleanup.
  Each mutation uses a case-bound idempotency key, and each source is verified
  by a fresh read.
- Do-not-readd suppression entries survive erasure and replay. Replay never
  restores a subscription and brings contacts back with delivery disabled.
- After `receipt --confirm-complete`, run `dataops erasure draft --case-dir DIR
  --task TASK-ID --thread GMAIL-MESSAGE-ID --subject ORIGINAL-SUBJECT`. Load a
  website API credential scoped to `privacy.erasure.delivery` into `DTC_TOKEN`
  through the authorized operator environment. The command stores the reviewed
  export as an encrypted private website case file, verifies the recipient link, and queues
  the original-thread reply to the verified address. Both bodies contain the
  fixed template and a download link. The case key deduplicates retries.
- Run `mail-status` before approving the exact queue revision, then use the
  authorized queue send route and read back the send using `mail-status`.
  Live draft preparation requires the agreed template digest.
  The sender verifies the link again before dispatch. The delivery limit is 20 MiB.
- The link is a credential. The website stores its SHA-256 digest and keeps the
  ciphertext available until the case-copy deadline, seven days from export for
  The website can open the encrypted file only with the token from the link.
  live cases. Opening the link shows the filename and size. Clicking Download
  submits a POST and records its time. Request restore records a request for the
  operator to review under the SOP. Supported synthetic sources replay from the
  original sealed recovery copy.
- Run `delivery-status` with the same case directory to read download times,
  restore requests and expiry evidence into the case record. `expire` removes
  the local payloads due for expiry and calls the website expiry operation. The
  website worker also clears expired bytes and digests independently.

`dataops erasure synthetic-check --synthetic --retention-seconds 60` exercises
the core flow against a disposable fixture, and deployment runs it. To include
the website delivery round trip, run `dataops privacy synthetic-check --synthetic
--retention-seconds 10 --delivery-origin http://127.0.0.1:PORT --json` with a
disposable local website and its synthetic operator credential. This verifies
the draft, file bytes, repeat download audit, restore request, replay, and
expiry. No mail is queued.

## Slack moderation poller adapter

On the operator machine with the Slack moderation CLI installed, run
`dataops privacy synthetic-check --synthetic --retention-seconds 60 --slack-moderation --json`
to include a round trip through the adapter. The subprocess reports collection
counts and verifies recipient export, erasure, an idempotent retry, separately
authorized AES-256-GCM restore and expiration. No data are dispatched.

Run individual phases with
`dataops privacy slack-moderation --synthetic --operation OPERATION`.
Use a fresh private case directory and pass `--case-dir` to each case operation.
`init` needs explicit `--retention-seconds`. `preview` writes the approval
digest to `operator/preview.json`. `export` writes `recipient/data.json` with
that digest. `erase` requires the same approval and a separate private
`--key-file` with 32 bytes. `verify` rechecks erasure. `authorize-restore`
requires `--confirm` and writes `operator/restore-approval.json`. Supply that
approval and the key to `restore`. Run `expire` to remove expired ciphertext.
See the [Slack moderation adapter documentation](https://github.com/DataTalksClub/slack-moderation#dataops-privacy-adapter).

This covers a synthetic case in the poller's local SQLite schema. The central
moderation archive and attachments in `slack-mod-app`, historical reports,
backups and the external Slack provider remain outside the verified coverage.

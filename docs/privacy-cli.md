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

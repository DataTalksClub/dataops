# PostgreSQL cards outbox rehearsal

Install `outbox.sql` after `schema.sql`. The trigger reads the raw DynamoDB
AttributeValue image from `dataops_v1.items.item` for `source = 'cards'`.
It writes one intent per dispatched handler in the same transaction. An intent
contains the source key, the handler kind and its target ID. The rehearsal
consumes intents with synthetic workers.

## Cards stream behavior

The Cards table uses `NEW_AND_OLD_IMAGES`. The
`GuestEventCardCreated` mapping admits an INSERT with a string
`guestIntake.jobId`, or a MODIFY with `guestIntake.status = 'queued'` or a
string `publicSite.requestedAt`. DELETE and unchanged item images emit nothing.
The mapping applies once to the entire Lambda invocation. Each admitted record
then runs the following checks, in this order.

| Intent | Handler dispatch |
| --- | --- |
| `site-publish` | Requires a new `publicSite` map and a valid Card ID. On MODIFY, compares status, title, public description/speakers, sponsorship, template, public event timing/status, publish request and nudge. Before the new image has a listing ID, compares matching Event page URLs in `cardLinks` and `references` too. |
| `livestream` | Requires a new `livestream` map and a valid Card ID. On MODIFY, compares mode, privacy, meeting ID, Zoom URL, event status, Card status/stage, listing ID and sponsorship. For a sponsored Card without a listing ID, also compares title, event timing/time zone and canonical Event page URLs. A livestream-only write still needs to pass the mapping. |
| `guest-intake` | Requires a lowercase, 64-character hexadecimal job ID. An admitted INSERT dispatches it regardless of intake status. An admitted MODIFY dispatches it when the new status is queued, even if it was already queued. |

Site and livestream resolve the ID from `id.S` or `PK.S` with the leading
`CARD#` removed. They accept 1–80 letters, digits or hyphens. Their handlers
read current state. Guest intake also reads durable job state and uses a
lease and stored message ID. The deployed handler propagates guest-intake
INSERT failures to the stream invocation. It catches site, livestream and
guest-intake MODIFY failures and relies on their backstops. The rehearsal
applies a uniform lease and retry protocol to all three intents.

Source references are the
[Cards stream mapping](../../infra/template.full.yaml#L1475),
[Lambda dispatch](../../backend/src/handler.ts#L562),
[site trigger](../../backend/src/sitePublish/trigger.ts),
[livestream trigger](../../backend/src/livestream/sync.ts#L196) and
[guest-intake worker](../../backend/src/events/guestIntakeWorker.ts#L60).

The banner service sends to its own SQS queue after creating a banner job.
Its input comes through a separate Lambda mapping. See the
[banner enqueue](../../backend/src/banners/service.ts#L74) and
[SQS mapping](../../infra/template.full.yaml#L1493).

## Baseline and replay

- Run `SET LOCAL dataops.baseline = 'on'` inside each baseline write
  transaction. Baseline suppresses both intents and replay receipts.
- If replaying an ordered change feed, set `dataops.replay_id` locally to a
  stable occurrence ID before each logical item mutation. The ID is scoped to
  `(source, pk, sk)` and allows 1–255 bytes. Set the same ID on retries of a
  source record, and a fresh ID for every distinct occurrence of a write on the
  same item. An untagged SQL write creates a new occurrence whenever the
  trigger sees a qualifying change.
- The trigger records the replay receipt even if the mutation creates no
  intents. The receipt persists after a queue row reaches a terminal state or
  is purged. Replaying a receipt suppresses enqueue only. Feed ordering and
  protection against stale writes to `items` belong to the change applier.
  A rollback removes the item write, receipt and intents together.
- Retain replay receipts for the entire replay window. This rehearsal has no
  receipt retention policy, feed applier or dead-letter redrive command.

## Worker protocol

1. Claim with `SELECT * FROM dataops_v1.outbox_claim(1, 60)` and commit
   promptly. The claim skips locked rows, increments `attempts` and assigns
   an expiring lease. Batch workers must finish each job within its lease.
2. Use the outbox ID as the delivery idempotency key and the returned attempt
   as the lease token. Complete with `outbox_complete(id, attempts)`, or fail
   with `outbox_fail(id, attempts, 'synthetic_error', 30, true)`. Both return
   false if the token fails to match an active lease. Pass short error codes
   to avoid persisting arbitrary worker error messages.
3. Retries become available after the caller's delay. The next claim can
   recover an expired lease. A permanent failure, a fifth failed attempt or
   an expired fifth lease moves the row to `state = 'dead'`. Claim calls
   sweep expired final leases in bounded batches.

The protocol is at-least-once. A worker can lose its lease after processing
an intent and before completing it. Leases fence queue updates. A future
consumer must enforce idempotency at the downstream effect boundary and
decide how to handle concurrent intents for the same target. This SQL
does not emulate Lambda's ordered shard processing, scheduled backstops,
or retries at the invocation level. The livestream Event page comparison
covers normalized stored URLs, the legacy host, the default HTTPS port and
an optional trailing slash. The TypeScript parser also accepts some legacy
Markdown link text and removes tracking parameters.

## Local verification

Apply `schema.sql`, `outbox.sql` and then `outbox_test.sql` with
`psql -X -v ON_ERROR_STOP=1` against a fresh PostgreSQL 16 rehearsal
database. The tests use synthetic AttributeValue rows and roll back their
changes. They cover the actual mapping gate, projection changes and
bookkeeping, baseline suppression, transactional rollback, durable replay
dedupe, retry delay, lease fencing and both final dead-letter paths.

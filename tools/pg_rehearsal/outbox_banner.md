# Transactional banner enqueue rehearsal

The Card banner POST route and site-publish cover preparation both call
`requestBanner`. It validates the request against the Card and its files,
derives a stable job ID from the render inputs and bundle, and conditionally
creates a queued job at `BANNERJOB#<id>` in both keys of the artifacts table.
An existing rendering or succeeded job is returned as-is. A failed job is
conditionally requeued under the same ID. [Banner route](../../backend/src/routes/cardBanners.ts) ·
[Cover preparation](../../backend/src/sitePublish/cover.ts#L95) ·
[Job ID](../../backend/src/banners/model.ts#L78) ·
[Artifact job persistence](../../backend/src/banners/jobs.ts)

The service issues a separate SQS send for a queued job. Its body contains
only `schema: 'dataops.card-banner.v1'` and `jobId`. A send exception leads
to an attempted job update to failed with `queue-delivery-failed`. The
independent SQS event mapping delivers single messages. The Lambda checks
the queue ARN and the envelope before dispatching `renderBannerJob`.
The worker leases the job, can recover an expired render lease and skips a
job already succeeded or failed. The SQS queue has its own dead-letter queue
with a maximum receive count of three. [Send and worker](../../backend/src/banners/service.ts#L37) ·
[Dispatch](../../backend/src/handler.ts#L594) ·
[Queue policy](../../infra/template.full.yaml#L1149) ·
[SQS mapping](../../infra/template.full.yaml#L1493)

## Prototype contract

Install `outbox_banner.sql` after `schema.sql` and `outbox.sql`. Call
`dataops_v1.outbox_banner_enqueue(request_id, queued_job)` inside the
caller transaction. Supply the prevalidated queued job as a raw DynamoDB
AttributeValue image, including `id.S`, `PK.S`, `SK.S`, `state.S` and
`updatedAt.S`. Both key strings must equal `BANNERJOB#<id>`, and the ID
must be 64 lowercase hexadecimal characters. App input and render validation
remain with the caller.

- A new request writes its replay receipt, the queued artifact row and a
  `card-banner` intent together. The function returns the new outbox ID.
  The view `dataops_v1.outbox_banner_messages` exposes the envelope by ID.
- Use the same request ID on a retry of the same request. The receipt is
  scoped to the job and survives removal of completed intents. Use a fresh
  request ID for a deliberate new attempt. A failed job is requeued in place
  using its original immutable inputs.
- A queued job with a pending or leased intent coalesces new requests.
  A distinct request for a queued job without an active intent can resume it,
  including a job loaded through the baseline importer. Rendering and
  succeeded jobs are reused. The function returns NULL when it creates no
  intent. The receipt also records requests that coalesce or reuse a job.
- `SET LOCAL dataops.baseline = 'on'` makes the explicit request function
  a no-op. Baseline imports can insert raw artifact rows directly. Ordinary
  Card and artifact writes emit no banner intents.
- A synthetic consumer can use the shared outbox lease, retry and dead-letter
  functions. The rehearsal applies those rules to delivery intents and
  represents render state separately on the artifact row. It does not send
  SQS messages, render images, or reproduce AWS receive-count behavior.
  A production caller would own the request ID across retries.

Apply `outbox_banner_test.sql` with `psql -X -v ON_ERROR_STOP=1` on a fresh
PostgreSQL 16 rehearsal database after installing the three SQL files. The
tests use synthetic rows and check rollback, replay, coalescing, baseline
suppression, explicit resume, failed-job retry, and the SQS envelope.

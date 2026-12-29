\set ON_ERROR_STOP on

-- Run against a fresh rehearsal DB after schema.sql, outbox.sql and outbox_banner.sql.
CREATE FUNCTION pg_temp.banner_assert(ok boolean, description text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF ok IS NOT TRUE THEN
        RAISE EXCEPTION 'banner outbox test failed: %', description;
    END IF;
END;
$$;

CREATE FUNCTION pg_temp.banner_image(job_id text, title text DEFAULT 'Synthetic event') RETURNS jsonb
LANGUAGE sql AS $$
    SELECT jsonb_build_object(
        'PK', jsonb_build_object('S', 'BANNERJOB#' || job_id),
        'SK', jsonb_build_object('S', 'BANNERJOB#' || job_id),
        'id', jsonb_build_object('S', job_id),
        'title', jsonb_build_object('S', title),
        'cardId', '{"S":"synthetic-banner"}'::jsonb,
        'state', '{"S":"queued"}'::jsonb,
        'updatedAt', '{"S":"2026-01-01T00:00:00.000Z"}'::jsonb
    );
$$;

BEGIN;
SET LOCAL dataops.baseline = 'on';
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('original-request', pg_temp.banner_image(repeat('a', 64))) IS NULL,
    'baseline suppresses explicit enqueue');
SELECT pg_temp.banner_assert(NOT EXISTS (SELECT FROM dataops_v1.items)
    AND NOT EXISTS (SELECT FROM dataops_v1.outbox_replay), 'baseline leaves no job or receipt');
ROLLBACK;

BEGIN;
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('original-request', pg_temp.banner_image(repeat('a', 64))) IS NOT NULL,
    'enqueue creates intent');
SELECT pg_temp.banner_assert((SELECT count(*) = 1 FROM dataops_v1.items WHERE source = 'artifacts'),
    'artifact job is visible in the enqueue transaction');
SELECT pg_temp.banner_assert((SELECT count(*) = 1 FROM dataops_v1.outbox_replay),
    'receipt is visible in the enqueue transaction');
ROLLBACK;

SELECT pg_temp.banner_assert(NOT EXISTS (SELECT FROM dataops_v1.items)
    AND NOT EXISTS (SELECT FROM dataops_v1.outbox)
    AND NOT EXISTS (SELECT FROM dataops_v1.outbox_replay), 'rollback removes the job, intent and receipt');

BEGIN;

-- Arbitrary writes and baseline-style imports do not enqueue banners.
INSERT INTO dataops_v1.items (source, pk, sk, item)
VALUES ('cards', 'CARD#synthetic-banner', 'CARD#synthetic-banner',
    '{"PK":{"S":"CARD#synthetic-banner"},"SK":{"S":"CARD#synthetic-banner"},"bannerJobId":{"S":"synthetic"}}');
INSERT INTO dataops_v1.items (source, pk, sk, item)
VALUES ('artifacts', 'BANNERJOB#' || repeat('b', 64), 'BANNERJOB#' || repeat('b', 64),
    pg_temp.banner_image(repeat('b', 64)));
SELECT pg_temp.banner_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox_banner_messages),
    'only an explicit banner request enqueues');

SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('original-request', pg_temp.banner_image(repeat('a', 64))) IS NOT NULL,
    'a rolled-back request can be retried');
SELECT pg_temp.banner_assert((
    SELECT message = jsonb_build_object('schema', 'dataops.card-banner.v1', 'jobId', repeat('a', 64))
    FROM dataops_v1.outbox_banner_messages
), 'message matches independent SQS contract');
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('original-request', pg_temp.banner_image(repeat('a', 64))) IS NULL,
    'replay of the same request is silent');
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('duplicate-while-queued', pg_temp.banner_image(repeat('a', 64), 'Other Title')) IS NULL,
    'a distinct request for an already pending job coalesces');

DO $$
DECLARE
    claimed dataops_v1.outbox;
BEGIN
    SELECT * INTO STRICT claimed FROM dataops_v1.outbox_claim();
    PERFORM pg_temp.banner_assert(claimed.kind = 'card-banner' AND claimed.attempts = 1,
        'banner intent uses the shared worker queue');
    PERFORM pg_temp.banner_assert(dataops_v1.outbox_banner_enqueue(
        'duplicate-while-leased', pg_temp.banner_image(repeat('a', 64))) IS NULL,
        'second request coalesces with a leased intent');
    PERFORM pg_temp.banner_assert(dataops_v1.outbox_complete(claimed.id, claimed.attempts),
        'synthetic worker can complete the delivery');
END;
$$;

DELETE FROM dataops_v1.outbox WHERE kind = 'card-banner';
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('original-request', pg_temp.banner_image(repeat('a', 64))) IS NULL,
    'durable replay receipt survives removal of completed intent');
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('explicit-resume', pg_temp.banner_image(repeat('b', 64))) IS NOT NULL,
    'a queued job loaded directly can be explicitly resumed');

UPDATE dataops_v1.items SET item = item || '{"state":{"S":"failed"},"error":{"S":"synthetic-failure"}}'
WHERE source = 'artifacts' AND pk = 'BANNERJOB#' || repeat('a', 64);
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('duplicate-while-queued', pg_temp.banner_image(repeat('a', 64))) IS NULL,
    'a replay of a previously coalesced request cannot retry a failed job');
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('explicit-retry', pg_temp.banner_image(repeat('a', 64), 'Other Title')
        || '{"updatedAt":{"S":"2026-01-02T00:00:00.000Z"}}') IS NOT NULL,
    'a new request requeues a failed job');
SELECT pg_temp.banner_assert((
    SELECT item #>> '{state,S}' = 'queued' AND item #>> '{error,S}' = ''
        AND item #>> '{updatedAt,S}' = '2026-01-02T00:00:00.000Z'
        AND item #>> '{title,S}' = 'Synthetic event'
    FROM dataops_v1.items WHERE source = 'artifacts' AND pk = 'BANNERJOB#' || repeat('a', 64)
), 'failed job retry preserves immutable inputs and clears error');

UPDATE dataops_v1.items SET item = item || '{"state":{"S":"rendering"}}'
WHERE source = 'artifacts' AND pk = 'BANNERJOB#' || repeat('a', 64);
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('while-rendering', pg_temp.banner_image(repeat('a', 64))) IS NULL,
    'rendering job is reused');
UPDATE dataops_v1.items SET item = item || '{"state":{"S":"succeeded"}}'
WHERE source = 'artifacts' AND pk = 'BANNERJOB#' || repeat('a', 64);
SELECT pg_temp.banner_assert(
    dataops_v1.outbox_banner_enqueue('after-success', pg_temp.banner_image(repeat('a', 64))) IS NULL,
    'succeeded job is reused');

DO $$
BEGIN
    BEGIN
        PERFORM dataops_v1.outbox_banner_enqueue('bad-image',
            pg_temp.banner_image(repeat('c', 64)) || '{"SK":{"S":"wrong-key"}}');
        RAISE EXCEPTION 'invalid banner job accepted';
    EXCEPTION WHEN invalid_parameter_value THEN
        NULL;
    END;
    PERFORM pg_temp.banner_assert(NOT EXISTS (
        SELECT FROM dataops_v1.outbox_replay WHERE replay_id = 'bad-image'
    ), 'invalid enqueue leaves no receipt');
END;
$$;

ROLLBACK;
\echo banner outbox tests passed

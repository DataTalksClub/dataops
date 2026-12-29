-- Install after outbox.sql. Banner requests are explicit artifacts writes.
BEGIN;

ALTER TABLE dataops_v1.outbox DROP CONSTRAINT outbox_kind_check;
ALTER TABLE dataops_v1.outbox ADD CONSTRAINT outbox_kind_check
    CHECK (kind IN ('site-publish', 'livestream', 'guest-intake', 'card-banner'));

CREATE INDEX outbox_banner_active
    ON dataops_v1.outbox (target_id)
    WHERE kind = 'card-banner' AND state IN ('pending', 'leased');

CREATE VIEW dataops_v1.outbox_banner_messages AS
SELECT id AS outbox_id,
    jsonb_build_object('schema', 'dataops.card-banner.v1', 'jobId', target_id) AS message
FROM dataops_v1.outbox
WHERE kind = 'card-banner';

CREATE FUNCTION dataops_v1.outbox_banner_enqueue(request_id text, queued_job jsonb) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    job_id text := queued_job #>> '{id,S}';
    job_key text := 'BANNERJOB#' || job_id;
    saved_job jsonb;
    saved_state text;
    intent_id bigint;
BEGIN
    IF current_setting('dataops.baseline', true) = 'on' THEN
        RETURN NULL;
    END IF;

    IF request_id IS NULL OR octet_length(request_id) NOT BETWEEN 1 AND 255 THEN
        RAISE EXCEPTION 'banner request id must be 1 to 255 bytes' USING ERRCODE = '22023';
    END IF;
    IF (job_id ~ '^[a-f0-9]{64}$'
        AND queued_job #> '{id,S}' = to_jsonb(job_id)
        AND queued_job #> '{PK,S}' = to_jsonb(job_key)
        AND queued_job #> '{SK,S}' = to_jsonb(job_key)
        AND queued_job #> '{state,S}' = '"queued"'::jsonb
        AND jsonb_typeof(queued_job #> '{updatedAt,S}') = 'string') IS NOT TRUE THEN
        RAISE EXCEPTION 'expected a queued BannerJob AttributeValue image with matching keys' USING ERRCODE = '22023';
    END IF;

    INSERT INTO dataops_v1.outbox_replay (source, pk, sk, replay_id)
    VALUES ('artifacts', job_key, job_key, request_id)
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    INSERT INTO dataops_v1.items (source, pk, sk, item)
    VALUES ('artifacts', job_key, job_key, queued_job)
    ON CONFLICT (source, pk, sk) DO NOTHING;

    -- Serialize requests for a given job while preserving its immutable input.
    SELECT item INTO STRICT saved_job FROM dataops_v1.items
    WHERE source = 'artifacts' AND pk = job_key AND sk = job_key
    FOR UPDATE;

    saved_state := saved_job #>> '{state,S}';
    IF saved_state IN ('succeeded', 'rendering') THEN
        RETURN NULL;
    ELSIF saved_state = 'failed' THEN
        UPDATE dataops_v1.items
        SET item = saved_job || jsonb_build_object(
            'state', queued_job -> 'state', 'updatedAt', queued_job -> 'updatedAt',
            'error', '{"S":""}'::jsonb)
        WHERE source = 'artifacts' AND pk = job_key AND sk = job_key;
    ELSIF saved_state = 'queued' THEN
        IF EXISTS (
            SELECT FROM dataops_v1.outbox
            WHERE kind = 'card-banner' AND target_id = job_id AND state IN ('pending', 'leased')
        ) THEN
            RETURN NULL;
        END IF;
    ELSE
        RAISE EXCEPTION 'invalid stored BannerJob state' USING ERRCODE = '22023';
    END IF;

    INSERT INTO dataops_v1.outbox (source, pk, sk, replay_id, kind, target_id)
    VALUES ('artifacts', job_key, job_key, request_id, 'card-banner', job_id)
    RETURNING id INTO intent_id;
    RETURN intent_id;
END;
$$;

COMMIT;

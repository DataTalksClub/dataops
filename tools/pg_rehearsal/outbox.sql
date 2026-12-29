-- Install after schema.sql. All effects are rehearsal intents.
BEGIN;

CREATE TABLE dataops_v1.outbox_replay (
    source text NOT NULL,
    pk text NOT NULL,
    sk text NOT NULL,
    replay_id text NOT NULL CHECK (octet_length(replay_id) BETWEEN 1 AND 255),
    PRIMARY KEY (source, pk, sk, replay_id)
);

CREATE TABLE dataops_v1.outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source text NOT NULL,
    pk text NOT NULL,
    sk text NOT NULL,
    replay_id text,
    kind text NOT NULL CHECK (kind IN ('site-publish', 'livestream', 'guest-intake')),
    target_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'done', 'dead')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    lease_until timestamptz,
    finished_at timestamptz,
    last_error text,
    CHECK ((state = 'leased') = (lease_until IS NOT NULL)),
    CHECK ((state IN ('done', 'dead')) = (finished_at IS NOT NULL)),
    FOREIGN KEY (source, pk, sk, replay_id) REFERENCES dataops_v1.outbox_replay
);

CREATE INDEX outbox_pending ON dataops_v1.outbox (available_at, id) WHERE state = 'pending';
CREATE INDEX outbox_leased ON dataops_v1.outbox (lease_until, id) WHERE state = 'leased';

-- Decode the AttributeValue types the stream's projection helpers read.
CREATE FUNCTION dataops_v1.outbox_plain(value jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
    SELECT CASE
        WHEN value ? 'S' THEN value -> 'S'
        WHEN value ? 'N' THEN to_jsonb((value ->> 'N')::double precision)
        WHEN value ? 'BOOL' THEN value -> 'BOOL'
        WHEN value -> 'NULL' = 'true'::jsonb THEN 'null'::jsonb
        WHEN value ? 'M' THEN (
            SELECT coalesce(jsonb_object_agg(key, dataops_v1.outbox_plain(entry))
                FILTER (WHERE dataops_v1.outbox_plain(entry) IS NOT NULL), '{}'::jsonb)
            FROM jsonb_each(value -> 'M') AS m(key, entry)
        )
        WHEN value ? 'L' THEN (
            SELECT coalesce(jsonb_agg(dataops_v1.outbox_plain(entry) ORDER BY position), '[]'::jsonb)
            FROM jsonb_array_elements(value -> 'L') WITH ORDINALITY AS l(entry, position)
        )
        WHEN value ? 'SS' THEN value -> 'SS'
        WHEN value ? 'NS' THEN (
            SELECT coalesce(jsonb_agg(entry::double precision ORDER BY position), '[]'::jsonb)
            FROM jsonb_array_elements_text(value -> 'NS') WITH ORDINALITY AS l(entry, position)
        )
    END;
$$;

CREATE FUNCTION dataops_v1.outbox_card_event_pages(card jsonb, canonical boolean)
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
    WITH links AS (
        SELECT entry ->> 'url' AS url, list_order, position
        FROM (VALUES (1, card -> 'cardLinks'), (2, card -> 'references')) AS lists(list_order, entries)
        CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(entries) = 'array' THEN entries ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS urls(entry, position)
        WHERE jsonb_typeof(entry -> 'url') = 'string'
    ), pages AS (
        SELECT list_order, position, CASE
            WHEN canonical THEN regexp_replace(
                regexp_replace(btrim(url), '^https://(prod\.)?datatalks\.club(:443)?/', 'https://datatalks.club/', 'i'),
                '/$', '')
            ELSE url
        END AS page
        FROM links
    )
    SELECT coalesce(jsonb_agg(page ORDER BY list_order, position), '[]'::jsonb)
    FROM pages
    WHERE CASE WHEN canonical
        THEN page ~ '^https://datatalks\.club/events/[1-9][0-9]*/[a-z0-9]+(-[a-z0-9]+)*$'
        ELSE page ~ '^https://(prod\.)?datatalks\.club/events/[1-9][0-9]*/'
    END;
$$;

CREATE FUNCTION dataops_v1.outbox_site_projection(card jsonb, with_event_page boolean)
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
    SELECT jsonb_build_array(
        card -> 'status', card -> 'title', card -> 'publicDescription',
        card -> 'publicSpeakers', card -> 'sponsored', card -> 'templateId',
        card #> '{eventTime,startIso}', card #> '{eventTime,endIso}',
        card #> '{eventTime,timeZone}', card #> '{eventTime,status}',
        card #> '{publicSite,requestedAt}', card #> '{publicSite,nudgedAt}',
        CASE WHEN with_event_page THEN dataops_v1.outbox_card_event_pages(card, false) END
    );
$$;

CREATE FUNCTION dataops_v1.outbox_livestream_projection(card jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
    SELECT jsonb_build_array(
        CASE WHEN jsonb_typeof(card -> 'livestream') = 'object' THEN jsonb_build_array(
            card #> '{livestream,mode}', card #> '{livestream,privacy}', card #> '{livestream,zoomMeetingId}'
        ) END,
        card #> '{eventTime,zoomUrl}', card #> '{eventTime,status}',
        card -> 'status', card -> 'stage', card #> '{publicSite,siteEventId}',
        coalesce(card -> 'sponsored' = 'true'::jsonb, false),
        CASE WHEN card -> 'sponsored' = 'true'::jsonb AND coalesce(card #>> '{publicSite,siteEventId}', '') = ''
            THEN jsonb_build_array(card -> 'title', card #> '{eventTime,startIso}', card #> '{eventTime,endIso}',
                card #> '{eventTime,timeZone}', dataops_v1.outbox_card_event_pages(card, true))
        END
    );
$$;

CREATE FUNCTION dataops_v1.outbox_capture_card() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    mutation_id text := nullif(current_setting('dataops.replay_id', true), '');
    guest_job_id text := NEW.item #>> '{guestIntake,M,jobId,S}';
    guest_queued boolean := coalesce(NEW.item #> '{guestIntake,M,status,S}' = '"queued"'::jsonb, false);
    card_id text := coalesce(NEW.item #>> '{id,S}', regexp_replace(NEW.item #>> '{PK,S}', '^CARD#', ''));
    with_event_page boolean := coalesce(NEW.item #>> '{publicSite,M,siteEventId,S}', '') = '';
    previous_card jsonb;
    next_card jsonb;
BEGIN
    IF current_setting('dataops.baseline', true) = 'on' THEN
        RETURN NULL;
    END IF;

    IF mutation_id IS NOT NULL THEN
        INSERT INTO dataops_v1.outbox_replay (source, pk, sk, replay_id)
        VALUES (NEW.source, NEW.pk, NEW.sk, mutation_id)
        ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' AND NEW.item = OLD.item THEN
        RETURN NULL;
    END IF;

    -- The event-source mapping gates the whole Lambda, including livestream.
    IF ((TG_OP = 'INSERT' AND jsonb_typeof(NEW.item #> '{guestIntake,M,jobId,S}') = 'string')
        OR (TG_OP = 'UPDATE' AND
            (guest_queued OR jsonb_typeof(NEW.item #> '{publicSite,M,requestedAt,S}') = 'string'))) IS NOT TRUE THEN
        RETURN NULL;
    END IF;

    IF card_id ~ '^[A-Za-z0-9-]{1,80}$'
        AND (jsonb_typeof(NEW.item #> '{publicSite,M}') = 'object'
            OR jsonb_typeof(NEW.item #> '{livestream,M}') = 'object') THEN
        next_card := dataops_v1.outbox_plain(jsonb_build_object('M', NEW.item));
        IF TG_OP = 'UPDATE' THEN
            previous_card := dataops_v1.outbox_plain(jsonb_build_object('M', OLD.item));
        END IF;

        IF jsonb_typeof(NEW.item #> '{publicSite,M}') = 'object' AND (
            TG_OP = 'INSERT' OR dataops_v1.outbox_site_projection(previous_card, with_event_page)
                IS DISTINCT FROM dataops_v1.outbox_site_projection(next_card, with_event_page)
        ) THEN
            INSERT INTO dataops_v1.outbox (source, pk, sk, replay_id, kind, target_id)
            VALUES (NEW.source, NEW.pk, NEW.sk, mutation_id, 'site-publish', card_id);
        END IF;

        IF jsonb_typeof(NEW.item #> '{livestream,M}') = 'object' AND (
            TG_OP = 'INSERT' OR dataops_v1.outbox_livestream_projection(previous_card)
                IS DISTINCT FROM dataops_v1.outbox_livestream_projection(next_card)
        ) THEN
            INSERT INTO dataops_v1.outbox (source, pk, sk, replay_id, kind, target_id)
            VALUES (NEW.source, NEW.pk, NEW.sk, mutation_id, 'livestream', card_id);
        END IF;
    END IF;

    IF guest_job_id ~ '^[a-f0-9]{64}$' AND (TG_OP = 'INSERT' OR guest_queued) THEN
        INSERT INTO dataops_v1.outbox (source, pk, sk, replay_id, kind, target_id)
        VALUES (NEW.source, NEW.pk, NEW.sk, mutation_id, 'guest-intake', guest_job_id);
    END IF;

    RETURN NULL;
END;
$$;

CREATE TRIGGER outbox_capture_card
AFTER INSERT OR UPDATE ON dataops_v1.items
FOR EACH ROW WHEN (NEW.source = 'cards')
EXECUTE FUNCTION dataops_v1.outbox_capture_card();

-- The claim transaction should commit before a worker begins processing.
-- The incrementing attempt is the fencing token for this outbox id.
CREATE FUNCTION dataops_v1.outbox_claim(batch_size integer DEFAULT 1, lease_seconds integer DEFAULT 60)
RETURNS SETOF dataops_v1.outbox
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    claimed_at timestamptz := clock_timestamp();
BEGIN
    IF batch_size IS NULL OR batch_size < 1 OR lease_seconds IS NULL OR lease_seconds < 1 THEN
        RAISE EXCEPTION 'batch_size and lease_seconds must be positive';
    END IF;

    WITH expired AS (
        SELECT id FROM dataops_v1.outbox
        WHERE state = 'leased' AND lease_until <= claimed_at AND attempts = 5
        ORDER BY lease_until, id
        LIMIT batch_size
        FOR UPDATE SKIP LOCKED
    )
    UPDATE dataops_v1.outbox AS job
    SET state = 'dead', lease_until = NULL, finished_at = claimed_at,
        last_error = 'final attempt expired'
    FROM expired WHERE job.id = expired.id;

    RETURN QUERY
    WITH ready AS (
        SELECT id FROM dataops_v1.outbox
        WHERE (state = 'pending' AND available_at <= claimed_at)
            OR (state = 'leased' AND lease_until <= claimed_at AND attempts < 5)
        ORDER BY CASE WHEN state = 'leased' THEN lease_until ELSE available_at END, id
        LIMIT batch_size
        FOR UPDATE SKIP LOCKED
    )
    UPDATE dataops_v1.outbox AS job
    SET state = 'leased', lease_until = claimed_at + make_interval(secs => lease_seconds),
        attempts = job.attempts + 1
    FROM ready WHERE job.id = ready.id
    RETURNING job.*;
END;
$$;

CREATE FUNCTION dataops_v1.outbox_complete(job_id bigint, attempt integer) RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    UPDATE dataops_v1.outbox
    SET state = 'done', finished_at = clock_timestamp(), lease_until = NULL, last_error = NULL
    WHERE id = job_id AND state = 'leased' AND attempts = attempt AND lease_until > clock_timestamp();
    RETURN FOUND;
END;
$$;

-- An explicitly permanent failure or a failed fifth claim goes straight to dead.
CREATE FUNCTION dataops_v1.outbox_fail(
    job_id bigint, attempt integer, error_code text, retry_seconds integer DEFAULT 30,
    retryable boolean DEFAULT true
) RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF retry_seconds IS NULL OR retry_seconds < 0 OR retryable IS NULL
        OR error_code IS NULL OR error_code !~ '^[a-z][a-z0-9_-]{0,63}$' THEN
        RAISE EXCEPTION 'failure requires a short error code, nonnegative delay and retry decision';
    END IF;

    UPDATE dataops_v1.outbox
    SET state = CASE WHEN retryable AND attempts < 5 THEN 'pending' ELSE 'dead' END,
        available_at = clock_timestamp() + make_interval(secs => retry_seconds),
        finished_at = CASE WHEN NOT retryable OR attempts = 5 THEN clock_timestamp() END,
        lease_until = NULL, last_error = error_code
    WHERE id = job_id AND state = 'leased' AND attempts = attempt AND lease_until > clock_timestamp();
    RETURN FOUND;
END;
$$;

COMMIT;

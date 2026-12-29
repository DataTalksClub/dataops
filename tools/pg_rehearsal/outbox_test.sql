\set ON_ERROR_STOP on

-- Run after schema.sql and outbox.sql on a fresh PostgreSQL 16 rehearsal database.
CREATE FUNCTION pg_temp.outbox_assert(ok boolean, description text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF ok IS NOT TRUE THEN
        RAISE EXCEPTION 'outbox test failed: %', description;
    END IF;
END;
$$;

CREATE FUNCTION pg_temp.outbox_card(extra jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE sql AS $$
    SELECT '{"PK":{"S":"CARD#test-outbox"},"SK":{"S":"CARD#test-outbox"},"title":{"S":"Synthetic event"}}'::jsonb || extra;
$$;

BEGIN;
SET LOCAL dataops.baseline = 'on';
SET LOCAL dataops.replay_id = 'synthetic-mutation';
INSERT INTO dataops_v1.items VALUES (
    'cards', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card(jsonb_build_object('guestIntake', jsonb_build_object('M',
        jsonb_build_object('jobId', jsonb_build_object('S', repeat('a', 64)))))));
UPDATE dataops_v1.items SET item = item || '{"publicSite":{"M":{"requestedAt":{"S":"first"}}}}';
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'baseline insert and update suppress effects');
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox_replay), 'baseline does not consume replay ids');
ROLLBACK;

BEGIN;
SET LOCAL dataops.replay_id = 'synthetic-mutation';
INSERT INTO dataops_v1.items VALUES (
    'cards', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card(jsonb_build_object('guestIntake', jsonb_build_object('M',
        jsonb_build_object('jobId', jsonb_build_object('S', repeat('a', 64)))))));
SELECT pg_temp.outbox_assert((SELECT count(*) = 1 FROM dataops_v1.outbox), 'intent visible in the item transaction');
SELECT pg_temp.outbox_assert((SELECT count(*) = 1 FROM dataops_v1.outbox_replay), 'receipt visible in the item transaction');
ROLLBACK;

SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.items), 'rollback removes card');
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'rollback removes intent');
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox_replay), 'rollback removes receipt');

BEGIN;

-- Retry the rolled-back occurrence and later replay it against a different image.
SET LOCAL dataops.replay_id = 'synthetic-mutation';
INSERT INTO dataops_v1.items VALUES (
    'cards', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card(jsonb_build_object('guestIntake', jsonb_build_object('M',
        jsonb_build_object('jobId', jsonb_build_object('S', repeat('a', 64)),
            'status', jsonb_build_object('S', 'queued'))),
        'publicSite', '{"M":{"requestedAt":{"S":"first"}}}'::jsonb,
        'livestream', '{"M":{"mode":{"S":"enabled"}}}'::jsonb)));
SELECT pg_temp.outbox_assert((
    SELECT array_agg(kind ORDER BY kind) = ARRAY['guest-intake', 'livestream', 'site-publish']
    FROM dataops_v1.outbox
), 'a guest-admitted insert invokes all three handlers');
SELECT pg_temp.outbox_assert((
    SELECT bool_and(target_id = CASE WHEN kind = 'guest-intake' THEN repeat('a', 64) ELSE 'test-outbox' END)
    FROM dataops_v1.outbox
), 'intents carry only the dispatch target and item identity');

SAVEPOINT before_claim;
SELECT pg_temp.outbox_assert((SELECT attempts = 1 FROM dataops_v1.outbox_claim()), 'first claim increments attempt');
ROLLBACK TO SAVEPOINT before_claim;
SELECT pg_temp.outbox_assert((SELECT bool_and(attempts = 0 AND state = 'pending') FROM dataops_v1.outbox),
    'claim rolls back');

DO $$
DECLARE
    job dataops_v1.outbox;
    other_job dataops_v1.outbox;
BEGIN
    SELECT * INTO STRICT job FROM dataops_v1.outbox_claim(1, 60);
    SELECT * INTO STRICT other_job FROM dataops_v1.outbox_claim(1, 60);
    PERFORM pg_temp.outbox_assert(job.id <> other_job.id, 'active lease excludes a job from a new claim');
    PERFORM pg_temp.outbox_assert(dataops_v1.outbox_complete(other_job.id, other_job.attempts), 'complete succeeds');
    PERFORM pg_temp.outbox_assert(NOT dataops_v1.outbox_complete(other_job.id, other_job.attempts), 'complete is fenced after success');
    SELECT * INTO STRICT other_job FROM dataops_v1.outbox_claim();
    PERFORM pg_temp.outbox_assert(dataops_v1.outbox_fail(other_job.id, other_job.attempts, 'permanent', 0, false),
        'permanent failure reported by owner');
    PERFORM pg_temp.outbox_assert((SELECT state = 'dead' FROM dataops_v1.outbox WHERE id = other_job.id),
        'permanent failure goes dead');

    PERFORM pg_temp.outbox_assert(dataops_v1.outbox_fail(job.id, job.attempts, 'temporary', 3600), 'retry recorded');
    PERFORM pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox_claim()), 'retry waits for availability');
    UPDATE dataops_v1.outbox SET available_at = clock_timestamp() - interval '1 second' WHERE id = job.id;
    SELECT * INTO STRICT job FROM dataops_v1.outbox_claim();
    PERFORM pg_temp.outbox_assert(job.attempts = 2 AND job.last_error = 'temporary', 'retry retains error and advances token');
    UPDATE dataops_v1.outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = job.id;
    PERFORM pg_temp.outbox_assert(NOT dataops_v1.outbox_complete(job.id, job.attempts), 'expired lease cannot complete');
    SELECT * INTO STRICT other_job FROM dataops_v1.outbox_claim();
    PERFORM pg_temp.outbox_assert(other_job.id = job.id AND other_job.attempts = 3, 'expired job is reclaimed');
    PERFORM pg_temp.outbox_assert(NOT dataops_v1.outbox_fail(job.id, job.attempts, 'stale'), 'stale worker cannot retry');
    PERFORM pg_temp.outbox_assert(NOT dataops_v1.outbox_complete(job.id, job.attempts), 'stale worker cannot complete');

    PERFORM pg_temp.outbox_assert(dataops_v1.outbox_fail(job.id, other_job.attempts, 'temporary', 0), 'owner releases retry');
    SELECT * INTO STRICT job FROM dataops_v1.outbox_claim();
    PERFORM pg_temp.outbox_assert(job.attempts = 4, 'fourth claim');
    PERFORM pg_temp.outbox_assert(dataops_v1.outbox_fail(job.id, job.attempts, 'temporary', 0), 'final retry available');
    SELECT * INTO STRICT job FROM dataops_v1.outbox_claim();
    PERFORM pg_temp.outbox_assert(job.attempts = 5, 'fifth claim');

    BEGIN
        PERFORM pg_temp.outbox_assert(dataops_v1.outbox_fail(job.id, job.attempts, 'exhausted', 0), 'owner fails fifth claim');
        PERFORM pg_temp.outbox_assert((SELECT state = 'dead' AND last_error = 'exhausted'
            FROM dataops_v1.outbox WHERE id = job.id), 'failed fifth claim goes dead');
        RAISE SQLSTATE 'P1234';
    EXCEPTION WHEN SQLSTATE 'P1234' THEN
        -- Exercise the final crash path with the same claim in a rolled-back subtransaction.
    END;

    UPDATE dataops_v1.outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = job.id;
    PERFORM pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox_claim()), 'expired final claim is never leased again');
    PERFORM pg_temp.outbox_assert((SELECT state = 'dead' AND last_error = 'final attempt expired'
        FROM dataops_v1.outbox WHERE id = job.id), 'expired final claim goes dead');
END;
$$;

-- Replay with a changed OLD image, even after terminal states and after queue data is gone.
DELETE FROM dataops_v1.outbox;
UPDATE dataops_v1.items SET item = item || '{"title":{"S":"Changed by a later write"}}';
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'receipt dedupes regardless of OLD image or outbox retention');
SET LOCAL dataops.replay_id = 'synthetic-next';
UPDATE dataops_v1.items SET item = item || '{"title":{"S":"Synthetic event"}}';
SELECT pg_temp.outbox_assert((
    SELECT array_agg(kind ORDER BY kind) = ARRAY['guest-intake', 'site-publish'] FROM dataops_v1.outbox
), 'distinct mutation can revisit old public content and a queued guest job is level-triggered');
DELETE FROM dataops_v1.outbox;

SET LOCAL dataops.replay_id = '';
UPDATE dataops_v1.items SET item = item;
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'identical image cannot requeue guest intake');
UPDATE dataops_v1.items SET item = item #- '{guestIntake}' || '{"notes":{"S":"private synthetic note"}}';
UPDATE dataops_v1.items SET item = item || '{"publicSite":{"M":{
    "requestedAt":{"S":"first"},"siteEventId":{"S":"7"},"status":{"S":"synced"}
}}}';
SELECT pg_temp.outbox_assert((
    SELECT array_agg(kind ORDER BY kind) = ARRAY['livestream'] FROM dataops_v1.outbox
), 'listing identity only triggers livestream, private edit triggers neither');
DELETE FROM dataops_v1.outbox;

UPDATE dataops_v1.items SET item = item || '{"cardLinks":{"L":[{"M":{"url":{"S":"https://datatalks.club/events/8/synthetic"}}}]}}';
UPDATE dataops_v1.items SET item = item;
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'bound listing ignores Event page edit and no-op');
UPDATE dataops_v1.items SET item = jsonb_set(item, '{publicSite,M,nudgedAt}', '{"S":"second"}');
SELECT pg_temp.outbox_assert((SELECT array_agg(kind) = ARRAY['site-publish'] FROM dataops_v1.outbox), 'explicit site nudge dispatches');
DELETE FROM dataops_v1.outbox;

UPDATE dataops_v1.items SET item = (item #- '{publicSite,M,siteEventId}') || '{"sponsored":{"BOOL":true}}';
DELETE FROM dataops_v1.outbox;
UPDATE dataops_v1.items SET item = jsonb_set(item, '{cardLinks,L,0,M,url,S}', '"https://prod.datatalks.club/events/8/synthetic/"');
SELECT pg_temp.outbox_assert((SELECT array_agg(kind) = ARRAY['site-publish'] FROM dataops_v1.outbox),
    'unbound site compares raw Event page URLs and livestream compares canonical URLs');
DELETE FROM dataops_v1.outbox;
UPDATE dataops_v1.items SET item = jsonb_set(item, '{cardLinks,L,0,M,url,S}', '"https://datatalks.club/events/9/other"');
SELECT pg_temp.outbox_assert((
    SELECT array_agg(kind ORDER BY kind) = ARRAY['livestream', 'site-publish'] FROM dataops_v1.outbox
), 'unbound sponsored link change dispatches both');
DELETE FROM dataops_v1.outbox;

DELETE FROM dataops_v1.items;
INSERT INTO dataops_v1.items VALUES ('cards', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card('{"publicSite":{"M":{"requestedAt":{"S":"first"}}},"livestream":{"M":{}}}'));
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'site and livestream INSERT need a mapping-admitted guest field');
UPDATE dataops_v1.items SET item = (item #- '{publicSite}') || '{"livestream":{"M":{"mode":{"S":"disabled"}}}}';
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'livestream-only UPDATE does not pass the mapping');
DELETE FROM dataops_v1.items;

INSERT INTO dataops_v1.items VALUES ('cards', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card('{"guestIntake":{"M":{"jobId":{"S":"invalid"}}}}'));
UPDATE dataops_v1.items SET item = jsonb_set(item, '{guestIntake,M,status}', '{"S":"queued"}');
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'mapping admission does not bypass job-id validation');
DELETE FROM dataops_v1.items;
INSERT INTO dataops_v1.items VALUES ('cards', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card('{"guestIntake":{"M":{"jobId":{"S":"invalid"}}},"publicSite":{"M":{}}}'));
SELECT pg_temp.outbox_assert((SELECT array_agg(kind) = ARRAY['site-publish'] FROM dataops_v1.outbox),
    'invalid job id does not suppress independent site dispatch on an admitted insert');
DELETE FROM dataops_v1.outbox;
DELETE FROM dataops_v1.items;

INSERT INTO dataops_v1.items VALUES ('tasks', 'CARD#test-outbox', 'CARD#test-outbox',
    pg_temp.outbox_card(jsonb_build_object('guestIntake', jsonb_build_object('M',
        jsonb_build_object('jobId', jsonb_build_object('S', repeat('a', 64)))))));
DELETE FROM dataops_v1.items;
SELECT pg_temp.outbox_assert(NOT EXISTS (SELECT FROM dataops_v1.outbox), 'other sources and deletes are silent');

ROLLBACK;
\echo outbox tests passed

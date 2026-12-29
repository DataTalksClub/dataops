-- Install only on the dedicated staging schema. Each drill uses a new run ID.
BEGIN;
SELECT pg_advisory_xact_lock(681741195, 4);

CREATE TABLE IF NOT EXISTS t4_reverse.reverse_runs (
    run_id uuid PRIMARY KEY,
    fenced_at_sequence bigint
);

CREATE TABLE IF NOT EXISTS t4_reverse.reverse_occurrences (
    run_id uuid NOT NULL REFERENCES t4_reverse.reverse_runs,
    occurrence_id uuid NOT NULL,
    transaction_id xid8 NOT NULL,
    PRIMARY KEY (run_id, occurrence_id),
    UNIQUE (run_id, transaction_id)
);

CREATE TABLE IF NOT EXISTS t4_reverse.reverse_changes (
    sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid NOT NULL,
    occurrence_id uuid NOT NULL,
    source text NOT NULL,
    pk text NOT NULL,
    sk text NOT NULL,
    before_item jsonb,
    after_item jsonb,
    CHECK (before_item IS NOT NULL OR after_item IS NOT NULL),
    FOREIGN KEY (run_id, occurrence_id) REFERENCES t4_reverse.reverse_occurrences
);

CREATE INDEX IF NOT EXISTS reverse_changes_run_sequence
    ON t4_reverse.reverse_changes (run_id, sequence);

CREATE OR REPLACE FUNCTION t4_reverse.capture_reverse_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    fixture_pattern constant text :=
        '^(?:TASK|CARD|AUDIT_EVENT)#reverse-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-';
    fixture_run uuid;
    occurrence uuid;
    fence bigint;
    item_key record;
BEGIN
    item_key := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    fixture_run := substring(item_key.pk FROM fixture_pattern)::uuid;

    IF TG_OP = 'UPDATE' THEN
        IF (fixture_run IS NOT NULL OR OLD.pk ~ fixture_pattern)
            AND (OLD.source, OLD.pk, OLD.sk) <> (NEW.source, NEW.pk, NEW.sk) THEN
            RAISE EXCEPTION 'reverse rehearsal disallows renaming fixture keys';
        END IF;
    END IF;
    IF fixture_run IS NULL OR item_key.sk <> item_key.pk OR NOT (
        (item_key.source = 'tasks' AND item_key.pk LIKE 'TASK#%')
        OR (item_key.source = 'cards' AND item_key.pk LIKE 'CARD#%')
        OR (item_key.source = 'audit-events' AND item_key.pk LIKE 'AUDIT_EVENT#%')
    ) THEN
        RETURN NULL;
    END IF;

    -- Hold the run lock until commit, so the fence drains accepted writers
    -- and ledger sequence is ordered by commit within this run.
    SELECT fenced_at_sequence INTO STRICT fence
        FROM t4_reverse.reverse_runs WHERE run_id = fixture_run FOR UPDATE;
    IF fence IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'reverse rehearsal writes fenced';
    END IF;

    occurrence := nullif(current_setting('t4_reverse.occurrence_id', true), '')::uuid;
    IF occurrence IS NULL THEN
        RAISE EXCEPTION 'reverse rehearsal fixture writes require an occurrence ID';
    END IF;
    INSERT INTO t4_reverse.reverse_occurrences VALUES (fixture_run, occurrence, pg_current_xact_id())
        ON CONFLICT (run_id, occurrence_id) DO NOTHING;
    IF NOT EXISTS (
        SELECT 1 FROM t4_reverse.reverse_occurrences
        WHERE run_id = fixture_run AND occurrence_id = occurrence
          AND transaction_id = pg_current_xact_id()
    ) THEN
        RAISE EXCEPTION 'reverse rehearsal occurrence ID reused in another transaction';
    END IF;

    INSERT INTO t4_reverse.reverse_changes
        (run_id, occurrence_id, source, pk, sk, before_item, after_item)
    VALUES (
        fixture_run, occurrence, item_key.source, item_key.pk, item_key.sk,
        CASE WHEN TG_OP <> 'INSERT' THEN OLD.item END,
        CASE WHEN TG_OP <> 'DELETE' THEN NEW.item END
    );
    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER reverse_capture
AFTER INSERT OR UPDATE OR DELETE ON t4_reverse.items
FOR EACH ROW EXECUTE FUNCTION t4_reverse.capture_reverse_change();

COMMIT;

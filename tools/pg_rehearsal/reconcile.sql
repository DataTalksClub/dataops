-- Aggregate-only diagnostics. Compare reference gaps with the source snapshot
-- before classifying them as import failures or deleting any relationships.
BEGIN READ ONLY;
SET LOCAL search_path = dataops_v1, pg_catalog;
SELECT source, count(*) AS physical_rows FROM items GROUP BY source ORDER BY source;
-- Project IDs once. Repeated JSON extraction in a nested loop across large
-- toasted documents can dominate execution time on a newly loaded database.
WITH t AS MATERIALIZED (SELECT id, assignee_id, card_id FROM tasks),
     c AS MATERIALIZED (SELECT id FROM cards),
     u AS MATERIALIZED (SELECT id FROM users),
     f AS MATERIALIZED (SELECT task_id FROM files)
SELECT (SELECT count(*) FROM t) AS tasks,
       (SELECT count(DISTINCT id) FROM t) AS distinct_task_ids,
       (SELECT count(*) FROM t WHERE card_id IS NOT NULL AND
           NOT EXISTS (SELECT FROM c WHERE c.id = t.card_id)) AS unmatched_cards,
       (SELECT count(*) FROM t WHERE assignee_id IS NOT NULL AND
           NOT EXISTS (SELECT FROM u WHERE u.id = t.assignee_id)) AS unmatched_assignees,
       (SELECT count(*) FROM f WHERE task_id <> 'library' AND
           NOT EXISTS (SELECT FROM t WHERE t.id = f.task_id)) AS unmatched_file_tasks,
       (SELECT count(*) FROM task_history) AS history_entries,
       (SELECT count(*) FROM newsletter_drafts) AS newsletter_drafts,
       (SELECT count(*) FROM newsletter_draft_revisions) AS revisions,
       (SELECT count(*) FROM task_room_mappings) AS upstream_mappings,
       (SELECT count(*) FROM outbox) AS intents;
COMMIT;

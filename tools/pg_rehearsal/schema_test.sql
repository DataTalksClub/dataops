-- Apply schema.sql first. Fixtures and changes are rolled back.
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.add_item(source text, pk text, sk text, attrs jsonb)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO dataops_v1.items VALUES
        (source, pk, sk, attrs || jsonb_build_object(
            'PK', jsonb_build_object('S', pk), 'SK', jsonb_build_object('S', sk)
        ))
$$;

SELECT pg_temp.add_item('tasks', 'TASK#t1', 'TASK#t1', '{
  "id":{"S":"t1"},"cardId":{"S":"c1"},"assigneeId":{"S":"u1"},
  "status":{"S":"todo"},"date":{"S":"2026-01-03"},"version":{"N":"1"},
  "openQueuePK":{"S":"OPEN"},"openQueueSK":{"S":"u:u1|T|2026-01-03|t1"},
  "taskHistory":{"L":[
    {"M":{"id":{"S":"h1"},"actorId":{"S":"former"},"createdAt":{"S":"2026-01-03T08:00:00.000Z"}}},
    {"M":{"id":{"S":"h2"},"createdAt":{"S":"2026-01-03T08:00:00.000Z"}}}
  ]},
  "fixture":{"M":{"nil":{"NULL":true},"big":{"N":"9007199254740993"},"bin":{"B":"AAE="},
                  "bs":{"BS":["AgM="]},"ns":{"NS":["1.20","2E+8"]},"ss":{"SS":["x","y"]},"flag":{"BOOL":false}}}
}');
SELECT pg_temp.add_item('tasks', 'TASK#t2', 'TASK#t2', '{
  "id":{"S":"t2"},"status":{"S":"todo"},"date":{"S":"2026-01-03"},"version":{"N":"1"},
  "openQueuePK":{"S":"OPEN"},"openQueueSK":{"S":"u:u1|T|2026-01-03|t2"},"taskHistory":{"L":[]}
}');
SELECT pg_temp.add_item('tasks', 'TASK#closed', 'TASK#closed', '{
  "id":{"S":"closed"},"status":{"S":"done"},"date":{"S":"2026-01-03"},"version":{"N":"4"},"taskHistory":{"L":[]}
}');
SELECT pg_temp.add_item('tasks', 'RECURRING#r1', 'RECURRING#r1', '{"id":{"S":"r1"}}');
SELECT pg_temp.add_item('cards', 'CARD#c1', 'CARD#c1', '{
  "id":{"S":"c1"},"version":{"N":"3"},"status":{"S":"active"},"stage":{"S":"preparation"},
  "ownerId":{"S":"u1"},"templateId":{"S":"tpl-1"},"templateVersion":{"N":"2"},
  "taskCount":{"N":"1"},"openTaskCount":{"N":"1"},
  "qna":{"M":{"roomId":{"S":"00067"},"slug":{"S":"saved-room"},
              "url":{"S":"https://example.invalid/saved-room"},"presentUrl":{"S":"https://example.invalid/view/00067"},
              "questions":{"L":[{"M":{"questionId":{"S":"q1"}}}]}}},
  "templateDefinitionSnapshot":{"M":{"taskRefs":{"L":[{"S":"ref-b"},{"S":"ref-a"}]}}},
  "selectedOptionalGroups":{"L":[{"S":"group-1"}]},"auditEventRefs":{"L":[{"M":{"auditEventId":{"S":"a1"}}}]}
}');
SELECT pg_temp.add_item('users', 'USER#u1', 'USER#u1', '{
  "id":{"S":"u1"},"name":{"S":"Example Owner"},"role":{"S":"operator"},"email":{"S":"owner@example.invalid"}
}');
SELECT pg_temp.add_item('users', 'USER#u2', 'USER#u2', '{
  "id":{"S":"u2"},"name":{"S":"Example Admin"},"role":{"S":"admin"},"disabled":{"BOOL":true}
}');
SELECT pg_temp.add_item('users', 'FORMER#former', 'FORMER#former', '{
  "id":{"S":"former"},"name":{"S":"Former Example"},"emailHash":{"S":"fixture-only"},"deletedAt":{"S":"2026-01-01"}
}');
SELECT pg_temp.add_item('files', 'FILE#f1', 'FILE#f1', '{
  "id":{"S":"f1"},"taskId":{"S":"t1"},"cardId":{"S":"c1"},"storagePath":{"S":"tasks/t1/example.txt"}
}');
SELECT pg_temp.add_item('files', 'FILE#lib1', 'FILE#lib1', '{"id":{"S":"lib1"},"library":{"BOOL":true}}');
SELECT pg_temp.add_item('files', 'FILE#lib2', 'FILE#lib2', '{"id":{"S":"lib2"},"taskId":{"S":"library"}}');
SELECT pg_temp.add_item('files', 'FILE#lib3', 'FILE#lib3', '{"id":{"S":"lib3"},"storagePath":{"S":"tasks/library/example.txt"}}');
SELECT pg_temp.add_item('artifacts', 'ARTIFACT#art1', 'ARTIFACT#art1', '{
  "id":{"S":"art1"},"fileId":{"S":"f1"},"taskId":{"S":"t1"},"cardId":{"S":"c1"},
  "dataClass":{"S":"private"},"visibility":{"S":"internal"},"tags":{"L":[{"S":"email-document"}]},
  "metadata":{"M":{"intakeItemId":{"S":"i1"}}}
}');
SELECT pg_temp.add_item('audit-events', 'AUDIT_EVENT#a1', 'AUDIT_EVENT#a1', '{
  "id":{"S":"a1"},"cardId":{"S":"c1"},"triggerTaskId":{"S":"t1"},"action":{"S":"card-completed"},
  "actorId":{"S":"former"},"createdAt":{"S":"2026-01-03T08:00:00.000Z"}
}');
SELECT pg_temp.add_item('audit-events', 'AUDIT#SECRETS', '2026-01-03T08:00:00.000Z#event', '{
  "createdAt":{"S":"2026-01-03T08:00:00.000Z"},"expiresAt":{"N":"1800000000"}
}');
SELECT pg_temp.add_item('templates', 'TEMPLATE#tpl-1', 'TEMPLATE#tpl-1', '{
  "id":{"S":"tpl-1"},"authoredId":{"S":"example-work"},"type":{"S":"example"},
  "version":{"N":"2"},"revision":{"S":"life-1"},"sourceRevision":{"S":"content-hash"},
  "sourceBlobSha":{"S":"git-blob"},"pinned":{"BOOL":true},"base":{"M":{"name":{"S":"Source Name"}}}
}');
SELECT pg_temp.add_item('templates', 'TEMPLATE_TYPE#example', 'TEMPLATE_TYPE#example', '{"templateId":{"S":"tpl-1"}}');
SELECT pg_temp.add_item('artifacts', 'NL_BLOCKS#issue-1', 'SET', '{
  "issueId":{"S":"issue-1"},"version":{"N":"4"},"blocks":{"L":[{"M":{"id":{"S":"b1"},"position":{"N":"1"}}}]},
  "approval":{"NULL":true}
}');
SELECT pg_temp.add_item('artifacts', 'NL_BLOCK_REV#issue-1', 'REV#00000010', '{"issueId":{"S":"issue-1"},"revision":{"N":"10"}}');
SELECT pg_temp.add_item('artifacts', 'NL_BLOCK_REV#issue-1', 'REV#00000002', '{"issueId":{"S":"issue-1"},"revision":{"N":"2"}}');
SELECT pg_temp.add_item('artifacts', 'NL_PAYLOAD#issue-1', 'HASH#payload', '{"issueId":{"S":"issue-1"},"draftVersion":{"N":"4"},"payloadHash":{"S":"payload"}}');
SELECT pg_temp.add_item('artifacts', 'NL_WEBVIEW#example-token', 'VIEW', '{"issueId":{"S":"issue-1"},"payloadHash":{"S":"payload"}}');
SELECT pg_temp.add_item('sponsor-crm', 'COMMUNICATION_DRAFT#comm-1#1', 'COMMUNICATION_DRAFT#comm-1#1', '{
  "id":{"S":"draft-1"},"communicationId":{"S":"comm-1"},"dealId":{"S":"deal-1"},
  "version":{"N":"1"},"payloadRef":{"S":"p1"},"GSI1SK":{"S":"DRAFT#0000000001"}
}');

INSERT INTO dataops_v1.task_room_mappings VALUES
    ('example-router-a', '00067', 't1', 'fixture-routing-export#row-1', '2026-01-03T08:00:00Z'),
    ('example-router-b', '00067', 'closed', 'fixture-routing-export#row-2', '2026-01-03T08:00:00Z');

INSERT INTO dataops_v1.knowledge_objects VALUES
    ('active.json', '{"revision":"rev-2","validation":{"id":"fixture-validation","expiresAt":1800000000000}}', '"fixture-etag"'),
    ('publications/rev-1.json', '{"revision":"rev-1","parent":null,"actor":"former",
       "entries":{"old.md":{"path":"old.md","sha":"blob-1","size":12,"type":"blob"}},
       "changes":[{"path":"old.md","operation":"create"}]}', NULL),
    ('publications/rev-2.json', '{"revision":"rev-2","parent":"rev-1","actor":"u1",
       "entries":{"new.md":{"path":"new.md","sha":"blob-1","size":12,"type":"blob"}},
       "changes":[{"path":"new.md","previousPath":"old.md","operation":"rename"}]}', NULL),
    ('jobs/knowledge-validation/fixture-validation/request.json',
        '{"id":"fixture-validation","baseRevision":"rev-2","actor":"u1","mutations":[{"path":"new.md"}]}', NULL),
    ('jobs/knowledge-validation/fixture-validation/dispatch.json', '{"dispatched":true}', NULL),
    ('jobs/knowledge-validation/fixture-validation/result.json', '{"status":"passed","runUrl":"https://example.invalid/run"}', NULL);

DO $$
DECLARE
    cursor_key text COLLATE "C";
    cursor_pk text COLLATE "C";
    affected integer;
BEGIN
    BEGIN
        INSERT INTO dataops_v1.items VALUES ('tasks', 'TASK#bad', 'TASK#bad', '{"PK":{"S":"TASK#other"}}');
        RAISE EXCEPTION 'inconsistent keys accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    IF (SELECT count(*) FROM dataops_v1.tasks) <> 3
       OR (SELECT version FROM dataops_v1.tasks WHERE pk = 'TASK#t1') IS DISTINCT FROM 1::numeric
       OR (SELECT item #> '{fixture,M}' FROM dataops_v1.tasks WHERE pk = 'TASK#t1') IS DISTINCT FROM
          '{"nil":{"NULL":true},"big":{"N":"9007199254740993"},"bin":{"B":"AAE="},"bs":{"BS":["AgM="]},
            "ns":{"NS":["1.20","2E+8"]},"ss":{"SS":["x","y"]},"flag":{"BOOL":false}}'::jsonb
       OR (SELECT array_agg(event_id ORDER BY history_position)
           FROM dataops_v1.task_history WHERE task_pk = 'TASK#t1') IS DISTINCT FROM ARRAY['h1','h2'] THEN
        RAISE EXCEPTION 'task filtering, typed values, or history order changed';
    END IF;

    INSERT INTO dataops_v1.items SELECT * FROM dataops_v1.items
    WHERE source = 'tasks' AND pk = 'TASK#t1' AND sk = pk
    ON CONFLICT (source, pk, sk) DO NOTHING;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN RAISE EXCEPTION 'duplicate create accepted'; END IF;

    IF EXISTS (
        SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) p
        WHERE n.nspname = 'dataops_v1' AND p.grantee = 0
    ) OR EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(c.relacl) p
        WHERE n.nspname = 'dataops_v1' AND p.grantee = 0
    ) THEN
        RAISE EXCEPTION 'rehearsal relations granted to PUBLIC';
    END IF;

    SELECT open_queue_sk, pk INTO cursor_key, cursor_pk
    FROM dataops_v1.tasks
    WHERE open_queue_pk = 'OPEN'
      AND open_queue_sk >= 'u:u1|T|' AND open_queue_sk < 'u:u1|T|2026-01-04'
    ORDER BY open_queue_sk, pk LIMIT 1;
    IF cursor_pk IS DISTINCT FROM 'TASK#t1' OR
       (SELECT array_agg(id ORDER BY open_queue_sk, pk)
        FROM dataops_v1.tasks
        WHERE open_queue_pk = 'OPEN'
          AND open_queue_sk >= 'u:u1|T|' AND open_queue_sk < 'u:u1|T|2026-01-04'
          AND (open_queue_sk, pk) > (cursor_key, cursor_pk))
        IS DISTINCT FROM ARRAY['t2'] THEN
        RAISE EXCEPTION 'queue cursor changed';
    END IF;

    UPDATE dataops_v1.items
    SET item = jsonb_set(item, '{version,N}', to_jsonb('4'::text))
    WHERE source = 'cards' AND pk = 'CARD#c1' AND sk = 'CARD#c1'
      AND (item #>> '{version,N}')::numeric = 3;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 1 THEN RAISE EXCEPTION 'current version rejected'; END IF;
    UPDATE dataops_v1.items SET item = jsonb_set(item, '{version,N}', to_jsonb('4'::text))
    WHERE source = 'cards' AND pk = 'CARD#c1' AND sk = 'CARD#c1'
      AND (item #>> '{version,N}')::numeric = 3;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN RAISE EXCEPTION 'stale version accepted'; END IF;

    IF (SELECT count(*) FROM dataops_v1.cards c
        JOIN dataops_v1.tasks t ON t.card_id = c.id
        JOIN dataops_v1.templates tpl ON tpl.id = c.template_id
        JOIN dataops_v1.template_type_guards g ON g.template_id = tpl.id AND g.type = tpl.type
        JOIN dataops_v1.audit_events a ON a.id = c.audit_event_refs #>> '{0,M,auditEventId,S}'
        JOIN dataops_v1.former_users f ON f.id = a.actor_id
        JOIN dataops_v1.team_user_directory u ON u.id = c.owner_id
        JOIN dataops_v1.artifacts ar ON ar.card_id = c.id AND ar.task_id = t.id
        JOIN dataops_v1.files fi ON fi.id = ar.file_id AND fi.card_id = c.id
        WHERE c.version = 4 AND c.template_version = 2 AND c.task_count = 1 AND c.open_task_count = 1
          AND c.template_definition_snapshot #>> '{taskRefs,L,0,S}' = 'ref-b'
          AND tpl.base #>> '{name,S}' = 'Source Name' AND tpl.source_revision <> tpl.source_blob_sha
          AND a.trigger_task_id = t.id AND fi.admin_only_area IS NULL AND u.role = 'operator' AND NOT u.disabled
          AND ar.data_class = 'private' AND ar.visibility = 'internal' AND ar.intake_item_id = 'i1') <> 1 THEN
        RAISE EXCEPTION 'cross-entity ids, stored permissions or projections changed';
    END IF;
    IF (SELECT count(*) FROM dataops_v1.files WHERE admin_only_area = 'documents') <> 3
       OR (SELECT count(*) FROM dataops_v1.audit_events WHERE is_secret_access AND id IS NULL
           AND expires_at_epoch = 1800000000) <> 1
       OR (SELECT count(*) FROM dataops_v1.team_user_directory WHERE id = 'u2' AND disabled) <> 1
       OR (SELECT count(*) FROM dataops_v1.users WHERE id = 'former') <> 0
       OR (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'dataops_v1'
           AND table_name IN ('team_user_directory', 'former_users') AND column_name IN ('item', 'email')) <> 0 THEN
        RAISE EXCEPTION 'restricted or former identity projection changed';
    END IF;

    IF (SELECT count(*) FROM dataops_v1.card_qna_snapshots
        WHERE card_id = 'c1' AND room_id = '00067' AND slug = 'saved-room'
          AND present_url = 'https://example.invalid/view/00067'
          AND questions #>> '{0,M,questionId,S}' = 'q1') <> 1
       OR (SELECT array_agg(m.task_id ORDER BY m.source_system)
           FROM dataops_v1.task_room_mappings m JOIN dataops_v1.tasks t ON t.id = m.task_id
           WHERE m.upstream_room_id = '00067') IS DISTINCT FROM ARRAY['t1','closed']
       OR (SELECT count(*) FROM dataops_v1.task_room_mappings
           WHERE source_system = 'example-router-a' AND task_id = 't1'
             AND source_reference = 'fixture-routing-export#row-1'
             AND verified_at = '2026-01-03T08:00:00Z') <> 1
       OR (SELECT count(*) FROM dataops_v1.task_room_mappings WHERE task_id = 't2') <> 0 THEN
        RAISE EXCEPTION 'stored Q&A snapshot or independently loaded task routing changed';
    END IF;

    IF (SELECT array_agg(revision ORDER BY sk) FROM dataops_v1.newsletter_draft_revisions
        WHERE pk = 'NL_BLOCK_REV#issue-1') IS DISTINCT FROM ARRAY[2,10]::numeric[]
       OR (SELECT count(*) FROM dataops_v1.newsletter_drafts d
           JOIN dataops_v1.newsletter_frozen_payloads p ON p.issue_id = d.issue_id AND p.draft_version = d.version
           JOIN dataops_v1.newsletter_web_views w ON w.issue_id = p.issue_id AND w.payload_hash = p.payload_hash
           WHERE w.web_view_token = 'example-token' AND d.approval = '{"NULL":true}' AND d.blocks #>> '{0,M,id,S}' = 'b1') <> 1
       OR (SELECT payload_ref FROM dataops_v1.sponsor_communication_drafts WHERE communication_id = 'comm-1')
           IS DISTINCT FROM 'p1'
       OR (SELECT count(*) FROM dataops_v1.artifacts) <> 1 THEN
        RAISE EXCEPTION 'draft identity, history, or placement changed';
    END IF;

    IF (SELECT count(*) FROM dataops_v1.knowledge_head h
        JOIN dataops_v1.knowledge_changes c ON c.revision = h.revision
        JOIN dataops_v1.knowledge_entries n ON n.revision = h.revision AND n.path = c.path
        JOIN dataops_v1.knowledge_entries o ON o.revision = c.parent_revision AND o.path = c.previous_path
        JOIN dataops_v1.knowledge_validation_drafts v ON v.id = h.validation_id AND v.base_revision = h.revision
        WHERE h.etag = '"fixture-etag"' AND h.validation_expires_ms = 1800000000000
          AND v.dispatched AND v.receipt_status = 'passed' AND c.operation = 'rename'
          AND n.sha = o.sha AND c.change_position = 1) <> 1 THEN
        RAISE EXCEPTION 'knowledge pointer, revision history, or candidate changed';
    END IF;

    UPDATE dataops_v1.knowledge_objects
    SET body = '{"revision":"rev-1"}', etag = '"fixture-next-etag"'
    WHERE object_key = 'active.json' AND body ->> 'revision' = 'rev-2' AND etag = '"fixture-etag"';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 1 THEN RAISE EXCEPTION 'valid publication pointer write rejected'; END IF;
    UPDATE dataops_v1.knowledge_objects SET body = '{"revision":"rev-2"}'
    WHERE object_key = 'active.json' AND body ->> 'revision' = 'rev-1' AND etag = '"fixture-etag"';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN RAISE EXCEPTION 'stale publication pointer token accepted'; END IF;
END
$$;

-- With fixtures this small a sequential scan is cheaper by default.
SET LOCAL enable_seqscan = off;
EXPLAIN (COSTS OFF)
SELECT pk FROM dataops_v1.tasks
WHERE open_queue_pk = 'OPEN' AND open_queue_sk >= 'u:u1|T|'
  AND open_queue_sk < 'u:u1|T|2026-01-04'
  AND (open_queue_sk, pk) > ('u:u1|T|2026-01-03|t1', 'TASK#t1')
ORDER BY open_queue_sk, pk LIMIT 1;

ROLLBACK;

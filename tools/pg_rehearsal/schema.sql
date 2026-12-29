-- PostgreSQL 16 rehearsal. See schema.md for source mappings and example queries.
BEGIN;

CREATE SCHEMA dataops_v1;

CREATE TABLE dataops_v1.items (
    source text COLLATE "C" NOT NULL,
    pk text COLLATE "C" NOT NULL,
    sk text COLLATE "C" NOT NULL,
    item jsonb NOT NULL,
    PRIMARY KEY (source, pk, sk),
    CONSTRAINT item_keys_match CHECK ((
        jsonb_typeof(item) = 'object'
        AND item -> 'PK' = jsonb_build_object('S', pk)
        AND item -> 'SK' = jsonb_build_object('S', sk)
    ) IS TRUE)
);

CREATE VIEW dataops_v1.tasks AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       (item #>> '{version,N}')::numeric AS version,
       item #>> '{status,S}' AS status,
       (item #>> '{date,S}') COLLATE "C" AS date,
       item #>> '{cardId,S}' AS card_id,
       item #>> '{assigneeId,S}' AS assignee_id,
       item #>> '{linkedCardId,S}' AS linked_card_id,
       item #> '{dependsOn,L}' AS depends_on,
       item #>> '{templateId,S}' AS template_id,
       item #>> '{templateTaskRef,S}' AS template_task_ref,
       (item #>> '{templateTaskOrder,N}')::numeric AS template_task_order,
       (item #>> '{templateVersion,N}')::numeric AS template_version,
       item #>> '{templateSourceRevision,S}' AS template_source_revision,
       item #> '{templateDefinitionSnapshot,M}' AS template_definition_snapshot,
       item #>> '{createdAt,S}' AS created_at,
       (item #>> '{updatedAt,S}') COLLATE "C" AS updated_at,
       item #>> '{completedAt,S}' AS completed_at,
       coalesce(nullif(item #>> '{completedAt,S}', ''),
                nullif(item #>> '{updatedAt,S}', ''),
                item #>> '{date,S}', '') COLLATE "C" AS completion_sort,
       item #>> '{openQueuePK,S}' AS open_queue_pk,
       (item #>> '{openQueueSK,S}') COLLATE "C" AS open_queue_sk
FROM dataops_v1.items
WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk;

CREATE INDEX tasks_by_date ON dataops_v1.items
    ((item #>> '{date,S}') COLLATE "C", (item #>> '{status,S}'), pk)
    WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk;
CREATE INDEX tasks_by_card ON dataops_v1.items
    ((item #>> '{cardId,S}'), (item #>> '{date,S}') COLLATE "C", pk)
    WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk;
CREATE INDEX tasks_by_status ON dataops_v1.items
    ((item #>> '{status,S}'), (item #>> '{date,S}') COLLATE "C", pk)
    WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk;
CREATE INDEX tasks_by_owner ON dataops_v1.items
    ((item #>> '{assigneeId,S}'), (item #>> '{date,S}') COLLATE "C", pk)
    WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk;
CREATE INDEX tasks_by_update ON dataops_v1.items
    ((item #>> '{updatedAt,S}') COLLATE "C", pk)
    WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk;
CREATE INDEX tasks_open_queue ON dataops_v1.items
    ((item #>> '{openQueuePK,S}'), (item #>> '{openQueueSK,S}') COLLATE "C", pk)
    WHERE source = 'tasks' AND pk LIKE 'TASK#%' AND sk = pk
      AND item #>> '{openQueueSK,S}' IS NOT NULL;

CREATE VIEW dataops_v1.task_history AS
SELECT t.pk AS task_pk, t.id AS task_id, h.ordinality AS history_position,
       h.event #>> '{M,id,S}' AS event_id,
       h.event #>> '{M,cardId,S}' AS card_id,
       h.event #>> '{M,actorId,S}' AS actor_id,
       h.event #>> '{M,action,S}' AS action,
       h.event #>> '{M,createdAt,S}' AS created_at,
       h.event -> 'M' AS item
FROM dataops_v1.tasks AS t
CROSS JOIN LATERAL
    jsonb_array_elements(t.item #> '{taskHistory,L}') WITH ORDINALITY AS h(event, ordinality);

CREATE VIEW dataops_v1.cards AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       (item #>> '{version,N}')::numeric AS version,
       item #>> '{status,S}' AS status,
       item #>> '{stage,S}' AS stage,
       item #>> '{ownerId,S}' AS owner_id,
       item #>> '{anchorDate,S}' AS anchor_date,
       item #>> '{endDate,S}' AS end_date,
       item #>> '{templateId,S}' AS template_id,
       (item #>> '{templateVersion,N}')::numeric AS template_version,
       item #>> '{templateSourceRevision,S}' AS template_source_revision,
       (item #>> '{taskCount,N}')::numeric AS task_count,
       (item #>> '{openTaskCount,N}')::numeric AS open_task_count,
       item #>> '{updatedAt,S}' AS updated_at,
       item #> '{templateDefinitionSnapshot,M}' AS template_definition_snapshot,
       item #> '{selectedOptionalGroups,L}' AS selected_optional_groups,
       item #> '{auditEventRefs,L}' AS audit_event_refs
FROM dataops_v1.items
WHERE source = 'cards' AND pk LIKE 'CARD#%' AND sk = pk;

CREATE INDEX cards_by_owner_status ON dataops_v1.items
    ((item #>> '{ownerId,S}'), (item #>> '{status,S}'), pk)
    WHERE source = 'cards' AND pk LIKE 'CARD#%' AND sk = pk;
CREATE INDEX cards_by_template ON dataops_v1.items ((item #>> '{templateId,S}'), pk)
    WHERE source = 'cards' AND pk LIKE 'CARD#%' AND sk = pk;

-- Historical Q&A saved on the Card. External task routing uses its own table.
CREATE VIEW dataops_v1.card_qna_snapshots AS
SELECT pk AS card_pk, id AS card_id,
       item #>> '{qna,M,roomId,S}' AS room_id,
       item #>> '{qna,M,slug,S}' AS slug,
       item #>> '{qna,M,url,S}' AS url,
       item #>> '{qna,M,presentUrl,S}' AS present_url,
       item #>> '{qna,M,questionsSavedAt,S}' AS questions_saved_at,
       item #> '{qna,M,questions,L}' AS questions,
       item #> '{qna,M}' AS snapshot
FROM dataops_v1.cards
WHERE item #> '{qna,M}' IS NOT NULL;

CREATE INDEX cards_by_saved_qna_room ON dataops_v1.items
    ((item #>> '{qna,M,roomId,S}'), pk)
    WHERE source = 'cards' AND pk LIKE 'CARD#%' AND sk = pk
      AND item #> '{qna,M}' IS NOT NULL;

-- Import only mappings attested by their upstream routing source.
CREATE TABLE dataops_v1.task_room_mappings (
    source_system text COLLATE "C" NOT NULL CHECK (btrim(source_system) <> ''),
    upstream_room_id text COLLATE "C" NOT NULL CHECK (btrim(upstream_room_id) <> ''),
    task_id text COLLATE "C" NOT NULL CHECK (btrim(task_id) <> ''),
    source_reference text NOT NULL CHECK (btrim(source_reference) <> ''),
    verified_at timestamptz NOT NULL,
    PRIMARY KEY (source_system, upstream_room_id, task_id)
);

CREATE INDEX task_room_mappings_by_task ON dataops_v1.task_room_mappings (task_id);

CREATE VIEW dataops_v1.users AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       item #>> '{name,S}' AS name,
       item #>> '{email,S}' AS email,
       item #>> '{role,S}' AS role,
       (item #>> '{disabled,BOOL}')::boolean AS disabled,
       item #>> '{picture,S}' AS picture
FROM dataops_v1.items
WHERE source = 'users' AND pk LIKE 'USER#%' AND sk = pk;

CREATE VIEW dataops_v1.team_user_directory AS
SELECT id, name, role, disabled IS TRUE AS disabled, nullif(picture, '') AS picture
FROM dataops_v1.users;

CREATE VIEW dataops_v1.former_users AS
SELECT pk, item #>> '{id,S}' AS id, item #>> '{name,S}' AS name,
       item #>> '{deletedAt,S}' AS deleted_at
FROM dataops_v1.items
WHERE source = 'users' AND pk LIKE 'FORMER#%' AND sk = pk;

CREATE VIEW dataops_v1.files AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       item #>> '{taskId,S}' AS task_id,
       item #>> '{cardId,S}' AS card_id,
       item #>> '{category,S}' AS category,
       item #>> '{storagePath,S}' AS storage_path,
       item #>> '{createdAt,S}' AS created_at,
       CASE WHEN item #> '{library,BOOL}' = 'true'::jsonb
              OR item #>> '{taskId,S}' = 'library'
              OR item #>> '{storagePath,S}' LIKE 'tasks/library/%'
            THEN 'documents' END AS admin_only_area
FROM dataops_v1.items
WHERE source = 'files' AND pk LIKE 'FILE#%' AND sk = pk;

CREATE INDEX files_by_task ON dataops_v1.items ((item #>> '{taskId,S}'), sk)
    WHERE source = 'files' AND pk LIKE 'FILE#%' AND sk = pk;
CREATE INDEX files_by_category ON dataops_v1.items ((item #>> '{category,S}'), pk)
    WHERE source = 'files' AND pk LIKE 'FILE#%' AND sk = pk;

CREATE VIEW dataops_v1.artifacts AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       item #>> '{type,S}' AS type,
       item #>> '{status,S}' AS status,
       item #>> '{taskId,S}' AS task_id,
       item #>> '{cardId,S}' AS card_id,
       item #>> '{fileId,S}' AS file_id,
       item #>> '{storageProvider,S}' AS storage_provider,
       item #>> '{storageUri,S}' AS storage_uri,
       item #>> '{visibility,S}' AS visibility,
       item #>> '{dataClass,S}' AS data_class,
       item #>> '{metadata,M,intakeItemId,S}' AS intake_item_id,
       item #> '{tags,L}' AS tags
FROM dataops_v1.items
WHERE source = 'artifacts' AND pk LIKE 'ARTIFACT#%' AND sk = pk;

CREATE INDEX artifacts_by_task ON dataops_v1.items ((item #>> '{taskId,S}'), pk)
    WHERE source = 'artifacts' AND pk LIKE 'ARTIFACT#%' AND sk = pk;
CREATE INDEX artifacts_by_card ON dataops_v1.items ((item #>> '{cardId,S}'), pk)
    WHERE source = 'artifacts' AND pk LIKE 'ARTIFACT#%' AND sk = pk;
CREATE INDEX artifacts_by_file ON dataops_v1.items ((item #>> '{fileId,S}'), pk)
    WHERE source = 'artifacts' AND pk LIKE 'ARTIFACT#%' AND sk = pk;
CREATE INDEX artifacts_by_type_status ON dataops_v1.items
    ((item #>> '{type,S}'), (item #>> '{status,S}'), pk)
    WHERE source = 'artifacts' AND pk LIKE 'ARTIFACT#%' AND sk = pk;

CREATE VIEW dataops_v1.audit_events AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       item #>> '{action,S}' AS action,
       item #>> '{actorId,S}' AS actor_id,
       item #>> '{cardId,S}' AS card_id,
       item #>> '{taskId,S}' AS task_id,
       item #>> '{triggerTaskId,S}' AS trigger_task_id,
       item #>> '{userId,S}' AS user_id,
       (item #>> '{createdAt,S}') COLLATE "C" AS created_at,
       (item #>> '{expiresAt,N}')::numeric AS expires_at_epoch,
       pk LIKE 'AUDIT#SECRET#%' OR pk = 'AUDIT#SECRETS' AS is_secret_access
FROM dataops_v1.items
WHERE source = 'audit-events';

CREATE INDEX audit_events_by_card ON dataops_v1.items
    ((item #>> '{cardId,S}'), (item #>> '{createdAt,S}') COLLATE "C" DESC, pk, sk)
    WHERE source = 'audit-events';
CREATE INDEX audit_events_by_actor ON dataops_v1.items
    ((item #>> '{actorId,S}'), (item #>> '{createdAt,S}') COLLATE "C" DESC, pk, sk)
    WHERE source = 'audit-events';

CREATE VIEW dataops_v1.templates AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       item #>> '{authoredId,S}' AS authored_id,
       item #>> '{type,S}' AS type,
       (item #>> '{version,N}')::numeric AS version,
       item #>> '{revision,S}' AS revision,
       item #>> '{sourcePath,S}' AS source_path,
       item #>> '{sourceRevision,S}' AS source_revision,
       item #>> '{sourceBlobSha,S}' AS source_blob_sha,
       item #>> '{origin,S}' AS origin,
       (item #>> '{pinned,BOOL}')::boolean AS pinned,
       item #> '{base,M}' AS base,
       item #> '{taskDefinitions,L}' AS task_definitions
FROM dataops_v1.items
WHERE source = 'templates' AND pk LIKE 'TEMPLATE#%' AND sk = pk;

CREATE INDEX templates_by_type ON dataops_v1.items ((item #>> '{type,S}'), pk)
    WHERE source = 'templates' AND pk LIKE 'TEMPLATE#%' AND sk = pk;

CREATE VIEW dataops_v1.template_type_guards AS
SELECT pk, sk, item,
       substring(pk FROM length('TEMPLATE_TYPE#') + 1) AS type,
       item #>> '{templateId,S}' AS template_id
FROM dataops_v1.items
WHERE source = 'templates' AND pk LIKE 'TEMPLATE\_TYPE#%' AND sk = pk;

-- Draft partitions have exact (source, pk) lookups and ordered sk scans on the PK.
CREATE VIEW dataops_v1.newsletter_drafts AS
SELECT pk, sk, item,
       item #>> '{issueId,S}' AS issue_id,
       (item #>> '{version,N}')::numeric AS version,
       item #> '{blocks,L}' AS blocks,
       item -> 'approval' AS approval,
       item -> 'delivery' AS delivery
FROM dataops_v1.items
WHERE source = 'artifacts' AND pk LIKE 'NL\_BLOCKS#%' AND sk = 'SET';

CREATE VIEW dataops_v1.newsletter_draft_revisions AS
SELECT pk, sk, item,
       item #>> '{issueId,S}' AS issue_id,
       (item #>> '{revision,N}')::numeric AS revision,
       item #>> '{blockId,S}' AS block_id,
       item #>> '{origin,S}' AS origin,
       item #>> '{actorUserId,S}' AS actor_user_id,
       item #>> '{createdAt,S}' AS created_at
FROM dataops_v1.items
WHERE source = 'artifacts' AND pk LIKE 'NL\_BLOCK\_REV#%' AND sk LIKE 'REV#%';

CREATE VIEW dataops_v1.newsletter_frozen_payloads AS
SELECT pk, sk, item,
       item #>> '{issueId,S}' AS issue_id,
       item #>> '{payloadHash,S}' AS payload_hash,
       (item #>> '{draftVersion,N}')::numeric AS draft_version
FROM dataops_v1.items
WHERE source = 'artifacts' AND pk LIKE 'NL\_PAYLOAD#%' AND sk LIKE 'HASH#%';

CREATE VIEW dataops_v1.newsletter_web_views AS
SELECT pk, sk, item,
       substring(pk FROM length('NL_WEBVIEW#') + 1) AS web_view_token,
       item #>> '{issueId,S}' AS issue_id,
       item #>> '{payloadHash,S}' AS payload_hash
FROM dataops_v1.items
WHERE source = 'artifacts' AND pk LIKE 'NL\_WEBVIEW#%' AND sk = 'VIEW';

CREATE VIEW dataops_v1.sponsor_communication_drafts AS
SELECT pk, sk, item,
       item #>> '{id,S}' AS id,
       item #>> '{communicationId,S}' AS communication_id,
       item #>> '{dealId,S}' AS deal_id,
       (item #>> '{version,N}')::numeric AS version,
       item #>> '{payloadRef,S}' AS payload_ref,
       (item #>> '{GSI1SK,S}') COLLATE "C" AS version_key
FROM dataops_v1.items
WHERE source = 'sponsor-crm' AND pk LIKE 'COMMUNICATION\_DRAFT#%' AND sk = pk;

CREATE INDEX communication_draft_versions ON dataops_v1.items
    ((item #>> '{communicationId,S}'), (item #>> '{GSI1SK,S}') COLLATE "C" DESC, pk)
    WHERE source = 'sponsor-crm' AND pk LIKE 'COMMUNICATION\_DRAFT#%' AND sk = pk;

-- Optional private S3 JSON metadata, loaded separately from the Dynamo snapshot.
-- Blob bytes keep their existing objects/<sha> identity outside this schema.
CREATE TABLE dataops_v1.knowledge_objects (
    object_key text COLLATE "C" PRIMARY KEY,
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    etag text
);

CREATE VIEW dataops_v1.knowledge_head AS
SELECT object_key, etag, body,
       body ->> 'revision' AS revision,
       body #>> '{validation,id}' AS validation_id,
       (body #>> '{validation,expiresAt}')::bigint AS validation_expires_ms
FROM dataops_v1.knowledge_objects
WHERE object_key = 'active.json';

CREATE VIEW dataops_v1.knowledge_publications AS
SELECT object_key, body,
       body ->> 'revision' AS revision,
       body ->> 'parent' AS parent_revision,
       body ->> 'actor' AS actor_id,
       body ->> 'createdAt' AS created_at,
       body ->> 'message' AS message
FROM dataops_v1.knowledge_objects
WHERE object_key LIKE 'publications/%.json';

CREATE UNIQUE INDEX knowledge_publications_by_revision ON dataops_v1.knowledge_objects
    ((body ->> 'revision')) WHERE object_key LIKE 'publications/%.json';

CREATE VIEW dataops_v1.knowledge_entries AS
SELECT p.revision, e.path, e.entry ->> 'sha' AS sha,
       (e.entry ->> 'size')::bigint AS size_bytes, e.entry ->> 'type' AS type,
       e.entry
FROM dataops_v1.knowledge_publications AS p
CROSS JOIN LATERAL jsonb_each(p.body -> 'entries') AS e(path, entry);

CREATE VIEW dataops_v1.knowledge_changes AS
SELECT p.revision, p.parent_revision, p.actor_id, p.created_at,
       c.ordinality AS change_position, c.change ->> 'path' AS path,
       c.change ->> 'previousPath' AS previous_path, c.change ->> 'operation' AS operation,
       c.change
FROM dataops_v1.knowledge_publications AS p
CROSS JOIN LATERAL jsonb_array_elements(p.body -> 'changes')
    WITH ORDINALITY AS c(change, ordinality);

CREATE VIEW dataops_v1.knowledge_validation_drafts AS
SELECT r.object_key, r.body,
       r.body ->> 'id' AS id,
       r.body ->> 'baseRevision' AS base_revision,
       r.body ->> 'actor' AS actor_id,
       r.body -> 'mutations' AS mutations,
       d.body -> 'dispatched' = 'true'::jsonb AS dispatched,
       v.body ->> 'status' AS receipt_status,
       v.body ->> 'runUrl' AS receipt_run_url
FROM dataops_v1.knowledge_objects AS r
LEFT JOIN dataops_v1.knowledge_objects AS d
    ON d.object_key = 'jobs/knowledge-validation/' || (r.body ->> 'id') || '/dispatch.json'
LEFT JOIN dataops_v1.knowledge_objects AS v
    ON v.object_key = 'jobs/knowledge-validation/' || (r.body ->> 'id') || '/result.json'
WHERE r.object_key LIKE 'jobs/knowledge-validation/%/request.json';

CREATE UNIQUE INDEX knowledge_validation_by_id ON dataops_v1.knowledge_objects
    ((body ->> 'id')) WHERE object_key LIKE 'jobs/knowledge-validation/%/request.json';

-- Views are for the trusted rehearsal connection. Runtime authorization still
-- requires the verified application principal and route-specific policy.
REVOKE ALL ON SCHEMA dataops_v1 FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA dataops_v1 FROM PUBLIC;

COMMIT;

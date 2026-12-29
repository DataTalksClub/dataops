# PostgreSQL 16 rehearsal schema

Apply [schema.sql](schema.sql) once to an empty rehearsal database. Load DynamoDB exports into `dataops_v1.items(source, pk, sk, item)`, using table suffixes from [tableNames.ts](../../backend/src/db/tableNames.ts). The primary key is `(source, pk, sk)`. The JSONB object retains the original uppercase `PK` and `SK` string AttributeValues, and PostgreSQL checks that they match the outer key. Additional sort-key families remain available in `items` even when they have no projection.

JSONB preserves each AttributeValue wrapper, number string, explicit DynamoDB null, set representation, base64 value, nested value and list order. It may reorder object keys and change JSON whitespace. Projections read known attributes and leave the full typed item available where appropriate. IDs remain opaque text, civil dates remain strings (including the undated Task sentinel), and versions come from DynamoDB `N` values.

## DynamoDB source map

| Projection | Actual storage and read behavior |
| --- | --- |
| `tasks`, `task_history` | `tasks / TASK#<id> / TASK#<id>`. The app uses indexes for date/status, card/date, status/date, and sparse `openQueuePK`/`openQueueSK`. The rehearsal also indexes owner and incremental update lookups. `task_history.history_position` is the 1-based position in `taskHistory.L`. Read it in that order even when events have the same timestamp. Other ordered lists such as `notesLog`, dependencies, and checklists stay in the item. The same source contains recurring and dependency rows, which are outside the Task projection. [Task repository](../../backend/src/db/tasks.ts), [ready index](../../backend/src/db/taskOpenQueueIndex.ts), [DynamoDB indexes](../../infra/template.full.yaml) |
| `cards`, `card_qna_snapshots` | `cards / CARD#<id> / CARD#<id>`. Keep status, stage, version, owner, task counts, Template ID/version, the definition snapshot, optional groups and audit references. The `qna` map records saved Q&A room IDs, exact URLs and historical questions. Native room assignment comes from the Site, and legacy room state comes from DataQnA. [Card repository](../../backend/src/db/cards.ts), [model](../../backend/src/types.ts), [Q&A service](../../backend/src/qna/service.ts) |
| `users`, `team_user_directory`, `former_users` | `users / USER#<id> / USER#<id>` for accounts and `FORMER#<id> / FORMER#<id>` for display tombstones. History can keep a former user's ID. The directory exposes peer display fields only. The API supplies the reader's own full record and applies sign-in normalization and authorization. [User repository](../../backend/src/db/users.ts), [user lifecycle](../../backend/src/db/userLifecycle.ts), [directory policy](../../backend/src/identity/adminOnlyAreas.ts) |
| `files` | `files / FILE#<id> / FILE#<id>`, indexed by Task and sort key. Library files use the same row family. The projection marks them `documents` using the stored library flag, reserved Task ID or storage path. The file route sorts each returned page by `createdAt` descending then ID ascending after DynamoDB pagination. [File repository](../../backend/src/db/files.ts), [library repository](../../backend/src/db/documentLibrary.ts), [file route](../../backend/src/routes/files.ts) |
| `artifacts` | `artifacts / ARTIFACT#<id> / ARTIFACT#<id>`, with Task, Card, file, type and status lookup fields. Storage provider, URI, visibility, data class, tags and intake linkage stay distinct. The application resolves the email-document exception using its configured bucket and prefix and the linked intake's source, route, and folder. [Artifact repository](../../backend/src/db/artifacts.ts), [record access policy](../../backend/src/identity/adminOnlyAreas.ts) |
| `audit_events` | `audit-events` holds `AUDIT_EVENT#<id>` work events and secret-access partitions `AUDIT#SECRET#<name>` and `AUDIT#SECRETS`. Secret-access rows use `<ISO time>#<UUID>` as SK and may have no `id` attribute. Order those histories by SK descending, and retain the TTL epoch. Work events retain their actor/target IDs even when the target has been deleted. [Task/Card lifecycle](../../backend/src/db/taskCardLifecycle.ts), [Card deletion](../../backend/src/db/cardDeletion.ts), [Template update audit](../../backend/src/db/cardTemplateUpdates.ts), [user lifecycle](../../backend/src/db/userLifecycle.ts), [secret access audit](../../backend/src/db/secrets.ts) |
| `templates`, `template_type_guards` | `templates / TEMPLATE#<id> / TEMPLATE#<id>` for the effective definition and `TEMPLATE_TYPE#<type>` for type ownership. Preserve authored ID, runtime ID, numeric version, lifetime revision, content hash, Git blob hash, pin and underlying base as separate fields. Card definition snapshots and update audits retain the Card's historical Template linkage. [Template repository](../../backend/src/db/templates.ts), [authored projection](../../backend/src/templates/authoredTemplates.ts) |
| `newsletter_drafts`, `newsletter_draft_revisions`, `newsletter_frozen_payloads`, `newsletter_web_views` | All use `artifacts`. The current draft is `NL_BLOCKS#<issueId> / SET`, history is `NL_BLOCK_REV#<issueId> / REV#<padded revision>`, approved payloads use `NL_PAYLOAD#<issueId> / HASH#<hash>`, and the published web-view pointer is `NL_WEBVIEW#<token> / VIEW`. Use the source PK/SK index for a specific issue's revision scan ordered by SK ascending. Draft versions, revision sequence, block list and positions, approval state, and payload hashes each serve a different purpose. [Draft repository](../../backend/src/newsletter/blocksStore.ts), [draft approval](../../backend/src/newsletter/draftApproval.ts) |
| `sponsor_communication_drafts` | `sponsor-crm / COMMUNICATION_DRAFT#<communicationId>#<version>`. Order per communication by `version_key DESC` using the stored padded secondary key. `payload_ref` identifies the separate, private `COMMUNICATION_PAYLOAD` row family. This projection is populated only if the corresponding source was exported. [Communication repository](../../backend/src/sponsorCommunications/repository.ts) |

## Separate sources

- Knowledge metadata is ordinary S3 JSON. The optional `knowledge_objects` table takes the original object key, JSON body and ETag, with `active.json` pointing to `publications/<revision>.json`. Publications keep their parent revision and contain a full manifest and an ordered changes array. The views expose these as `knowledge_head`, `knowledge_publications`, `knowledge_entries` and `knowledge_changes`. Read history by starting at the head or cursor revision, following `parent_revision`, and matching either path in the first applicable change per publication. Timestamp sort cannot replace that chain. The backend checks up to 100 publications per page and returns the next parent as its continuation. Blob bytes remain in the object store under `objects/<sha>`. [Knowledge store](../../backend/src/docs/knowledgeStore.ts)
- `knowledge_validation_drafts` joins S3 `jobs/knowledge-validation/<id>/request.json` to its optional `dispatch.json` and `result.json`. The request may contain editable content. `knowledge_head` carries a validation hold and its millisecond expiry when present. Unsaved knowledge editor text and its base revision are browser-only `dtc-doc-draft:<path>` and `dtc-doc-base:<path>` entries. Rehearsal data requires a separately supplied export to contain any of those drafts. [Validation storage](../../backend/src/docs/knowledgeValidation.ts), [editor lifecycle](../../frontend/src/surfaces/document-editor/lifecycle.js)
- `task_room_mappings` accepts independently sourced task routing records with a source-system namespace, exact upstream room ID, exact Task ID, source reference, and verification time. The primary key keeps the same room ID in two systems distinct and can represent multiple Tasks per room. Load rows only from separately verified evidence. No verified upstream routing export was available for this rehearsal. The fixture establishes the contract with synthetic rows. Card Q&A, task link URLs and ownership are separate facts.

## Permissions and limits

The rehearsal connection is trusted, and `PUBLIC` has no grants on the schema or its relations. The projections preserve authorization inputs. User roles, disabled accounts, Task assignee, Card owner, and file/artifact classification are still interpreted by the backend with the verified principal, including service-specific scopes. A regular operator can administer an owned Card, while Task execution, assignment and deletion have their own rules. A user directory projection is available for peer display. Knowledge content and validation artifacts remain private, and write validation, receipts and publisher privileges remain application concerns. [Actor policy](../../backend/src/identity/actor.ts), [Task route](../../backend/src/routes/tasks.ts), [Card route](../../backend/src/routes/cards.ts), [Template route](../../backend/src/routes/templates.ts), [knowledge authorization](../../backend/src/auth/knowledgePublisher.ts)

Snapshot loading can be partial. Historical references can outlive their targets, so there are no cross-source foreign keys. These views do not reproduce the runtime API or enforce its state transitions, permissions, TTL expiry, binary storage, or pagination tokens. The stored AWS history and cursor or permission inputs can be examined without runtime changes.

## Indexed cursor example

For one owner/kind queue slice, keep the same bounds on both requests. Use the backend's owner token encoding and the first day excluded by the filter. Carry `(open_queue_sk, pk)` from the last returned row. `open_queue_sk` already contains the attention day and Task ID. `pk` is a deterministic tie breaker and both order fields use bytewise collation. The backend merges the slices and applies readiness rules after reading candidates. Its existing wire cursor also binds the request filters and viewer. [Ready route](../../backend/src/routes/tasksReady.ts)

```sql
SELECT pk, open_queue_sk
FROM dataops_v1.tasks
WHERE open_queue_pk = 'OPEN'
  AND open_queue_sk >= 'u:u1|T|' AND open_queue_sk < 'u:u1|T|2026-01-04'
ORDER BY open_queue_sk, pk
LIMIT 1;

SELECT pk, open_queue_sk
FROM dataops_v1.tasks
WHERE open_queue_pk = 'OPEN'
  AND open_queue_sk >= 'u:u1|T|' AND open_queue_sk < 'u:u1|T|2026-01-04'
  AND (open_queue_sk, pk) > ('u:u1|T|2026-01-03|t1', 'TASK#t1')
ORDER BY open_queue_sk, pk
LIMIT 1;
```

Rows have no implicit ordering. The Task list route sorts most pages by date descending and ID ascending and uses completion time with update/date fallback for the done list. `completion_sort` exposes the fallback for that query. The database cursor above models the indexed ready-queue slice, with the case and collation behavior of the persisted queue sort key. [Task list implementation](../../backend/src/routes/tasks.ts)

## Conditional write examples

This example makes a version-guarded Card timestamp change after authorization and validation. In PostgreSQL at Read Committed, a competing update waits for the row and rechecks the version condition. A zero-row result means the key is absent or the expected version was stale. Read again if the distinction matters.

```sql
PREPARE touch_card(text, bigint, text) AS
UPDATE dataops_v1.items
SET item = item || jsonb_build_object(
    'version', jsonb_build_object('N', ($2 + 1)::text),
    'updatedAt', jsonb_build_object('S', $3)
)
WHERE source = 'cards' AND pk = 'CARD#' || $1 AND sk = pk
  AND (item #>> '{version,N}')::numeric = $2
RETURNING item;

EXECUTE touch_card('c1', 3, '2026-01-03T08:00:00.000Z');
```

For create-if-absent, use `INSERT ... ON CONFLICT (source, pk, sk) DO NOTHING RETURNING pk, sk`, and inspect the returned row before continuing. For a Template write, also compare its lifetime `revision` alongside `version` and handle its type guard in the same transaction. A Task transition that changes Card counters or appends audit events must perform all guarded writes, including the updated queue attributes and history, in one transaction. Roll it back if any expected row fails its guard.

The separate knowledge metadata contract can model conditional head replacement with an exact ETag plus an expected revision. Insert the verified immutable publication first, compare both tokens when updating the head, and roll back the transaction if the head update affects zero rows. The example uses fixture tokens.

```sql
UPDATE dataops_v1.knowledge_objects
SET body = '{"revision":"rev-1"}', etag = '"fixture-next-etag"'
WHERE object_key = 'active.json'
  AND body ->> 'revision' = 'rev-2' AND etag = '"fixture-etag"'
RETURNING etag;
```

## Verification

Run the schema and tests in an empty PostgreSQL 16 database. For example, start an isolated container without published ports, wait for `pg_isready`, then use its local socket.

```sh
docker run --detach --name dataops-schema-test --network none \
  --env POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
docker exec dataops-schema-test pg_isready -U postgres
docker exec -i dataops-schema-test psql -X -U postgres -v ON_ERROR_STOP=1 < tools/pg_rehearsal/schema.sql
docker exec -i dataops-schema-test psql -X -U postgres -v ON_ERROR_STOP=1 < tools/pg_rehearsal/schema_test.sql
docker container stop dataops-schema-test
docker container rm dataops-schema-test
```

The test rolls back its synthetic records, checks cross-entity IDs, typed values, history order, access-classification fields, draft and Q&A mappings, separate task routing, and stale version and ETag writes. Its small-fixture `EXPLAIN` shows whether the partial queue index can serve the continuation.
